import { lonLatToCrs, valueAtPath, type Camera } from '@urban-toolkit/autk-core';
import type { FeatureCollection, MultiPoint, Point } from 'geojson';

import { Layer } from './layer';
import type { Renderer } from './renderer';
import { symbolViewport } from './screen-units';
import shader from './shaders/heatmap.wgsl';
import type { LayerInfo, LayerRenderInfo } from './types-layers';

/** RGBA components between zero and one. */
type GradientColor = readonly [red: number, green: number, blue: number, alpha: number];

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
    opacity?: number;
}

const defaultGradient: readonly GradientColor[] = [
    [0, 0, 1, 1], [0, 1, 1, 1], [0, 1, 0, 1], [1, 1, 0, 1], [1, 0, 0, 1],
];

const additive: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one' };
const premultiplied: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };

/** Accumulates weighted point kernels, then colors the resulting density in layer order. */
export class HeatmapLayer extends Layer {
    private readonly points: number[] = [];
    private readonly gradient: Float32Array<ArrayBuffer>;
    private readonly radius: number;
    private readonly blur: number;
    private readonly uniforms = new Float32Array(20);
    private renderer?: Renderer;
    private kernelPipeline?: GPURenderPipeline;
    private colorPipeline?: GPURenderPipeline;
    private pointsBuffer?: GPUBuffer;
    private matrixBuffer?: GPUBuffer;
    private gradientBuffer?: GPUBuffer;
    private opacityBuffer?: GPUBuffer;
    private kernelGroup?: GPUBindGroup;
    private colorGroup?: GPUBindGroup;
    private density?: GPUTexture;
    private origin?: readonly number[];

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
            const value = weightProperty ? valueAtPath(properties, weightProperty) : 1;
            const weight = typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1;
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

    override get supportsColorMap(): boolean { return false; }

    createPipeline(renderer: Renderer): void {
        if (!this.points.length) return;
        const device = renderer.device;
        const bytes = this.points.length * Float32Array.BYTES_PER_ELEMENT;
        if (bytes > device.limits.maxBufferSize || this.gradient.byteLength > device.limits.maxStorageBufferBindingSize) {
            throw new Error('The heatmap exceeds the GPU buffer size limit.');
        }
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

    override prepareRender(camera: Camera, viewport?: readonly [number, number]): void {
        const origin = this.getOrigin();
        const { renderer, pointsBuffer, matrixBuffer, kernelPipeline, kernelGroup, colorPipeline, gradientBuffer, opacityBuffer } = this;
        if (!origin || !renderer || !pointsBuffer || !matrixBuffer || !kernelGroup || !kernelPipeline ||
            !colorPipeline || !gradientBuffer || !opacityBuffer) return;
        const [width, height] = viewport ?? [renderer.pixelWidth, renderer.pixelHeight];
        if (!width || !height) return;
        const { device } = renderer;
        if (!this.density || this.density.width !== width || this.density.height !== height) {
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
        if (origin !== this.origin) {
            const local = new Float32Array(this.points.length);
            for (let offset = 0; offset < this.points.length; offset += 3) {
                local[offset] = this.points[offset] - origin[0];
                local[offset + 1] = this.points[offset + 1] - origin[1];
                local[offset + 2] = this.points[offset + 2];
            }
            device.queue.writeBuffer(pointsBuffer, 0, local);
            this.origin = origin;
        }
        const [cssWidth, cssHeight] = symbolViewport(camera);
        this.uniforms.set(camera.getViewProjectionMatrix());
        this.uniforms.set([Math.max(cssWidth, 1), Math.max(cssHeight, 1), this.radius, this.blur], 16);
        device.queue.writeBuffer(matrixBuffer, 0, this.uniforms);
        if (this._renderInfoIsDirty) {
            device.queue.writeBuffer(opacityBuffer, 0, new Float32Array([this.layerRenderInfo.opacity]));
            this._renderInfoIsDirty = false;
        }
        const pass = renderer.commandEncoder.beginRenderPass({
            label: 'Heatmap kernel accumulation',
            colorAttachments: [{
                view: this.density.createView(), loadOp: 'clear', storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 0 },
            }],
        });
        pass.setPipeline(kernelPipeline);
        pass.setBindGroup(0, kernelGroup);
        pass.setVertexBuffer(0, pointsBuffer);
        pass.draw(6, this.points.length / 3);
        pass.end();
    }

    renderPass(_camera: Camera, pass: GPURenderPassEncoder): void {
        if (!this.colorPipeline || !this.colorGroup) return;
        pass.setPipeline(this.colorPipeline);
        pass.setBindGroup(0, this.colorGroup);
        pass.draw(6);
    }

    override destroy(): void {
        this.density?.destroy();
        this.pointsBuffer?.destroy();
        this.matrixBuffer?.destroy();
        this.gradientBuffer?.destroy();
        this.opacityBuffer?.destroy();
    }
}
