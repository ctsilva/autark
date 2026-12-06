/**
 * @module HeatmapLayer
 * Map layer that draws a density heatmap of weighted points.
 *
 * `AutkMap.loadHeatmap` creates this layer through the layer manager. It draws
 * in two passes. Before the main pass, `prepareRender` draws each point as an
 * instanced quad into an offscreen single-channel density texture the size of
 * the render target; additive blending sums the weights of overlapping
 * kernels. In the main pass, `renderPass` draws one full-screen quad that reads
 * the density, clamps it to [0, 1], looks the value up in the gradient and
 * blends the premultiplied color over the layers drawn before it.
 *
 * Kernel sizes are in CSS pixels, so the heatmap keeps its screen size as the
 * camera zooms. Points are converted to the workspace CRS once, in the
 * constructor, and uploaded relative to the map origin whenever the origin
 * changes. The shaders are in `shaders/heatmap.wgsl`.
 */

import { isNumericLike, lonLatToCrs, type Camera } from '@urban-toolkit/autk-core';
import type { FeatureCollection, MultiPoint, Point } from 'geojson';

import { authoredProperty } from './feature-style';
import { Layer } from './layer';
import type { Renderer } from './renderer';
import { symbolViewport } from './screen-units';
import shader from './shaders/heatmap.wgsl';
import type { LayerInfo, LayerRenderInfo } from './types-layers';

/** RGBA components between zero and one. */
type GradientColor = readonly [red: number, green: number, blue: number, alpha: number];

/** Parameters for `AutkMap.loadHeatmap`. */
export interface LoadHeatmapParams {
    /** Point or multipoint features in WGS 84. */
    collection: FeatureCollection<Point | MultiPoint>;
    /** Full-strength kernel radius in CSS pixels. Defaults to 10. */
    radius?: number;
    /** CSS pixels over which the kernel falls to zero. Defaults to 15. */
    blur?: number;
    /** Numeric property giving each feature a weight between zero and one. Defaults to one. */
    weightProperty?: string;
    /** Equally spaced colors from the lowest to the highest density. */
    gradient?: readonly GradientColor[];
    /** Layer opacity between zero and one. Defaults to 1. */
    opacity?: number;
}

/** Blue, cyan, green, yellow, red. */
const defaultGradient: readonly GradientColor[] = [
    [0, 0, 1, 1], [0, 1, 1, 1], [0, 1, 0, 1], [1, 1, 0, 1], [1, 0, 0, 1],
];

// Kernel pass: overlapping kernels add up.
const additive: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one' };
// Color pass: the fragment shader outputs premultiplied alpha.
const premultiplied: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };

/** Accumulates weighted point kernels, then colors the resulting density in layer order. */
export class HeatmapLayer extends Layer {
    /** Workspace-CRS x, y and weight of each point, three numbers per point. */
    private readonly points: number[] = [];
    /** Gradient colors flattened to RGBA floats. */
    private readonly gradient: Float32Array<ArrayBuffer>;
    private readonly radius: number;
    private readonly blur: number;
    /** Kernel uniforms: view-projection matrix (16 floats), CSS viewport width and height, radius, blur. */
    private readonly uniforms = new Float32Array(20);
    private renderer?: Renderer;
    private kernelPipeline?: GPURenderPipeline;
    private colorPipeline?: GPURenderPipeline;
    private pointsBuffer?: GPUBuffer;
    /** Uniform buffer for `uniforms`: the matrix plus viewport, radius and blur. */
    private matrixBuffer?: GPUBuffer;
    private gradientBuffer?: GPUBuffer;
    private opacityBuffer?: GPUBuffer;
    private kernelGroup?: GPUBindGroup;
    private colorGroup?: GPUBindGroup;
    /** Offscreen r16float density texture, recreated when the viewport size changes. */
    private density?: GPUTexture;
    /** Origin used for the last upload of `pointsBuffer`. */
    private origin?: readonly number[];

    /**
     * Validates the parameters and converts the points to the workspace CRS.
     * GPU resources are created later, in `createPipeline`.
     *
     * @param info Layer identity and ordering metadata.
     * @param renderInfo Initial render state. Its `opacity` is used by the color pass.
     * @param params Points, kernel size, weights and gradient.
     * @param crs Workspace CRS the points are converted to.
     * @param getOrigin Returns the current map origin, or undefined before one is set.
     * @throws When radius or blur is negative or not a finite 32-bit float, or
     * both are zero; when the gradient is empty or has a color that is not four
     * values between zero and one; when a feature is not a Point or MultiPoint;
     * when a coordinate is outside longitude ±180 or latitude ±90; or when a point
     * cannot be converted to the workspace CRS.
     */
    constructor(
        info: LayerInfo,
        renderInfo: LayerRenderInfo,
        { collection, radius = 10, blur = 15, weightProperty, gradient = defaultGradient }: LoadHeatmapParams,
        crs: string,
        private readonly getOrigin: () => readonly number[] | undefined,
    ) {
        super(info, renderInfo);
        if (![radius, blur, radius + blur].every(value => Number.isFinite(Math.fround(value)) && value >= 0) ||
            radius + blur <= 0) {
            throw new Error('Heatmap radius and blur must be nonnegative with a positive total kernel size.');
        }
        if (!gradient.length || gradient.some(color =>
            color.length !== 4 || color.some(value => !Number.isFinite(value) || value < 0 || value > 1))) {
            throw new Error('Heatmap gradient requires one or more normalized RGBA colors.');
        }
        this.radius = radius;
        this.blur = blur;
        this.gradient = new Float32Array(gradient.flat());
        for (const { geometry, properties } of collection.features) {
            if (geometry?.type !== 'Point' && geometry?.type !== 'MultiPoint') {
                throw new Error('Heatmaps require point or multipoint features.');
            }
            // Keep the default weight for missing fields and accept numeric strings like other styles.
            const value = weightProperty ? authoredProperty(properties, weightProperty) : 1;
            const weight = isNumericLike(value) ? Math.min(1, Math.max(0, Number(value))) : 1;
            if (!weight) continue;
            const coordinates = geometry.type === 'Point' ? [geometry.coordinates] : geometry.coordinates;
            for (const [longitude, latitude] of coordinates) {
                if (!(Math.abs(longitude) <= 180 && Math.abs(latitude) <= 90)) {
                    throw new Error('Heatmaps require geographic coordinates.');
                }
                const [x, y] = lonLatToCrs(crs, longitude, latitude);
                if (!Number.isFinite(x) || !Number.isFinite(y)) {
                    throw new Error('A heatmap point is outside the map projection.');
                }
                this.points.push(x, y, weight);
            }
        }
    }

    /** Always false: the heatmap colors density with its own gradient. */
    override get supportsColorMap(): boolean { return false; }

    /**
     * Creates the GPU buffers and the kernel and color pipelines.
     * Does nothing when there are no points to draw.
     *
     * @param renderer Renderer that provides the device, canvas format and sample count.
     * @throws When the point buffer or the gradient buffer exceeds the device limits.
     */
    createPipeline(renderer: Renderer): void {
        if (!this.points.length) return;
        const device = renderer.device;
        const bytes = this.points.length * Float32Array.BYTES_PER_ELEMENT;
        if (bytes > device.limits.maxBufferSize || this.gradient.byteLength > device.limits.maxStorageBufferBindingSize) {
            throw new Error('The heatmap exceeds the GPU buffer size limit.');
        }
        this.destroy();
        this.renderer = renderer;
        this.pointsBuffer = device.createBuffer({ size: bytes, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
        this.matrixBuffer = device.createBuffer({ size: this.uniforms.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        this.opacityBuffer = device.createBuffer({ size: 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        this.gradientBuffer = device.createBuffer({ size: this.gradient.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(this.gradientBuffer, 0, this.gradient);

        const module = device.createShaderModule({ label: 'Heatmap', code: shader });
        this.kernelPipeline = device.createRenderPipeline({
            label: 'Heatmap kernel accumulation',
            layout: 'auto',
            vertex: {
                module, entryPoint: 'kernelVertex',
                buffers: [{ arrayStride: 12, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }],
            },
            fragment: {
                module, entryPoint: 'kernelFragment',
                targets: [{ format: 'r16float', blend: { color: additive, alpha: additive } }],
            },
        });
        this.kernelGroup = device.createBindGroup({
            layout: this.kernelPipeline.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: { buffer: this.matrixBuffer } }],
        });
        this.colorPipeline = device.createRenderPipeline({
            label: 'Heatmap density colors',
            layout: 'auto',
            vertex: { module, entryPoint: 'colorVertex' },
            fragment: {
                module, entryPoint: 'colorFragment',
                targets: [{ format: renderer.canvasFormat, blend: { color: premultiplied, alpha: premultiplied } }],
            },
            depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'always' },
            multisample: { count: renderer.sampleCount },
        });
    }

    /**
     * Accumulates the point kernels into the density texture in a separate render pass.
     * Does nothing until the pipelines exist and the map has an origin.
     *
     * @param camera Camera whose view-projection places the points.
     * @param viewport Target size in device pixels. Defaults to the renderer size.
     */
    override prepareRender(camera: Camera, viewport?: readonly [number, number]): void {
        const origin = this.getOrigin();
        const { renderer, pointsBuffer, matrixBuffer, kernelPipeline, kernelGroup, colorPipeline, gradientBuffer, opacityBuffer } = this;
        if (!origin || !renderer || !pointsBuffer || !matrixBuffer || !kernelGroup || !kernelPipeline ||
            !colorPipeline || !gradientBuffer || !opacityBuffer) return;
        const [width, height] = viewport ?? [renderer.pixelWidth, renderer.pixelHeight];
        if (!width || !height) return;
        const { device } = renderer;
        // The density texture matches the target so the color pass reads one texel per pixel.
        const resized = !this.density || this.density.width !== width || this.density.height !== height;
        if (resized) {
            const density = device.createTexture({
                label: 'Heatmap density',
                size: [width, height], format: 'r16float',
                usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
            });
            this.density?.destroy();
            this.density = density;
            this.colorGroup = device.createBindGroup({
                layout: colorPipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 1, resource: density.createView() },
                    { binding: 2, resource: { buffer: gradientBuffer } },
                    { binding: 3, resource: { buffer: opacityBuffer } },
                ],
            });
        }
        const movedOrigin = origin !== this.origin;
        if (movedOrigin) {
            const local = new Float32Array(this.points.length);
            for (let offset = 0; offset < this.points.length; offset += 3) {
                local[offset] = this.points[offset] - origin[0];
                local[offset + 1] = this.points[offset + 1] - origin[1];
                local[offset + 2] = this.points[offset + 2];
            }
            device.queue.writeBuffer(pointsBuffer, 0, local);
            this.origin = origin;
        }
        // The shader scales kernels by the CSS viewport, so their size does not depend on the texture size.
        const [cssWidth, cssHeight] = symbolViewport(camera);
        if (this._renderInfoIsDirty) {
            device.queue.writeBuffer(opacityBuffer, 0, new Float32Array([this.layerRenderInfo.opacity]));
            this._renderInfoIsDirty = false;
        }
        const matrix = camera.getViewProjectionMatrix();
        const kernelWidth = Math.max(cssWidth, 1);
        const kernelHeight = Math.max(cssHeight, 1);
        if (!resized && !movedOrigin && this.uniforms[16] === kernelWidth && this.uniforms[17] === kernelHeight
            && matrix.every((value, index) => value === this.uniforms[index])) return;
        this.uniforms.set(matrix);
        this.uniforms.set([kernelWidth, kernelHeight, this.radius, this.blur], 16);
        device.queue.writeBuffer(matrixBuffer, 0, this.uniforms);
        const pass = renderer.commandEncoder.beginRenderPass({
            label: 'Heatmap kernel accumulation',
            colorAttachments: [{
                view: this.density!.createView(), loadOp: 'clear', storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 0 },
            }],
        });
        pass.setPipeline(kernelPipeline);
        pass.setBindGroup(0, kernelGroup);
        pass.setVertexBuffer(0, pointsBuffer);
        // Six vertices per quad, one instance per point.
        pass.draw(6, this.points.length / 3);
        pass.end();
    }

    /**
     * Draws the colored density as a full-screen quad in the main pass.
     *
     * @param _camera Unused.
     * @param pass Render-pass encoder for the main pass.
     */
    renderPass(_camera: Camera, pass: GPURenderPassEncoder): void {
        if (!this.colorPipeline || !this.colorGroup) return;
        pass.setPipeline(this.colorPipeline);
        pass.setBindGroup(0, this.colorGroup);
        pass.draw(6);
    }

    /** Releases the density texture and the GPU buffers. */
    override destroy(): void {
        this.density?.destroy();
        this.pointsBuffer?.destroy();
        this.matrixBuffer?.destroy();
        this.gradientBuffer?.destroy();
        this.opacityBuffer?.destroy();
        this.density = this.pointsBuffer = this.matrixBuffer = this.gradientBuffer = this.opacityBuffer = undefined;
        this.kernelGroup = this.colorGroup = this.kernelPipeline = this.colorPipeline = undefined;
        this.renderer = this.origin = undefined;
        this._renderInfoIsDirty = true;
    }
}
