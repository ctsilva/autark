/**
 * @module PipelineTriangleBorder
 * WebGPU line pipeline for rendering 2D triangle borders.
 *
 * This module defines {@link PipelineTriangleBorder}, a specialized rendering
 * pipeline used by triangle-based 2D layers to draw border edges. The pipeline
 * manages shader creation, GPU buffer allocation and uploads, uniform bind
 * groups inherited from the base pipeline, and indexed line-list draw calls.
 */

/// <reference types="@webgpu/types" />

import linesVertexSource from './shaders/triangle-02.vert.wgsl';
import linesFragmentSource from './shaders/triangle-02.frag.wgsl';
import wideLinesVertexSource from './shaders/triangle-border-wide.vert.wgsl';

import { Pipeline } from './pipeline';
import { Renderer } from './renderer';

import { Camera } from '@urban-toolkit/autk-core';
import type { ColorRGB } from '@urban-toolkit/autk-core';

import { Triangles2DLayer } from './layer-triangles2D';
import { updateSizeUniform } from './screen-units';
import { VertexFeatureStyle } from './vertex-feature-style';

const DEFAULT_BORDER_COLOR: ColorRGB = { r: 0, g: 0, b: 0, alpha: 1 };

/**
 * Rendering pipeline for drawing 2D triangle borders as indexed lines.
 *
 * `PipelineTriangleBorder` uploads border vertex positions, edge indices, and
 * per-vertex skipped flags from a {@link Triangles2DLayer}, then renders them
 * with a dedicated WebGPU line-list pipeline. It relies on the base
 * {@link Pipeline} implementation for shared camera and render-info uniform
 * management.
 */
export class PipelineTriangleBorder extends Pipeline {
    /** GPU vertex buffer containing border positions. */
    protected _positionBuffer!: GPUBuffer;

    /** GPU index buffer describing border line segments. */
    protected _borderIndicesBuffer!: GPUBuffer;

    /** GPU vertex buffer containing per-vertex skipped flags. */
    protected _skippedBuffer!: GPUBuffer;

    /** Compiled vertex shader module for border rendering. */
    protected _vertModule!: GPUShaderModule;

    /** Compiled fragment shader module for border rendering. */
    protected _fragModule!: GPUShaderModule;

    /** WebGPU render pipeline used for indexed border draw calls. */
    protected _pipeline!: GPURenderPipeline;

    /** Reused CPU-side upload buffer for border positions. */
    private _positionData: Float32Array<ArrayBuffer> | null = null;
    /** Reused CPU-side upload buffer for border indices. */
    private _indicesData: Uint32Array<ArrayBuffer> | null = null;
    /** Reused CPU-side upload buffer for skipped flags. */
    private _skippedData: Float32Array<ArrayBuffer> | null = null;
    private _border!: Triangles2DLayer;
    private _widePipeline?: GPURenderPipeline;
    private _pickPipeline?: GPURenderPipeline;
    private _pickBindings?: GPUBindGroup;
    private _pickIds?: GPUBuffer;
    private _pickRevision?: number;
    private _wideBindGroup?: GPUBindGroup;
    private _wideLayout?: GPUBindGroupLayout;
    private _wideVertexModule?: GPUShaderModule;
    private _boundStyle?: GPUBuffer;
    private _wideSizeBuffer?: GPUBuffer;
    private _wideAdjacencyBuffer?: GPUBuffer;
    private readonly _wideSizeData = new Float32Array(4);
    private _wideStyle?: VertexFeatureStyle;
    private _wideComponents: { nPoints: number; featureIndex?: number }[] = [];

    /**
     * Creates a triangle-border pipeline bound to a renderer.
     *
     * The renderer provides the GPU device, canvas format, sample count, and
     * shared rendering state required to allocate buffers and create the render
     * pipeline.
     *
     * @param renderer Renderer that owns the WebGPU device and render targets.
     */
    constructor(renderer: Renderer) {
        super(renderer);
    }

    /**
     * Border passes use the stroke color when one is configured.
     *
     * @param layer Layer instance whose render configuration is uploaded.
     * @returns RGB color consumed by the border shader uniform.
     */
    protected override resolveLayerColor(layer: Triangles2DLayer): ColorRGB {
        return layer.layerRenderInfo.strokeColor ?? DEFAULT_BORDER_COLOR;
    }

    protected override resolveLayerOpacity(layer: Triangles2DLayer): number {
        const info = layer.layerRenderInfo;
        return info.opacity * (info.strokeOpacity ?? 1);
    }

    protected override useLayerColorAlpha(): boolean { return true; }

    /**
     * Releases GPU resources owned by this pipeline.
     *
     * @returns Destroys this pipeline's buffers, then delegates to the base
     * pipeline to release shared resources such as uniform buffers and bind
     * groups.
     */
    override destroy(): void {
        this._positionBuffer?.destroy();
        this._borderIndicesBuffer?.destroy();
        this._skippedBuffer?.destroy();
        this._wideSizeBuffer?.destroy();
        this._wideAdjacencyBuffer?.destroy();
        this._wideStyle?.destroy();
        this._pickIds?.destroy();
        super.destroy();
    }

    /**
     * Builds GPU resources and uploads layer data for border rendering.
     *
     * This method creates shader modules, allocates vertex and index buffers,
     * initializes shared uniform bind groups, uploads the current layer data,
     * and creates the WebGPU render pipeline. It is expected to be called
     * before the first render pass for the layer.
     *
     * @param borders Triangle layer supplying border positions, edge indices,
     * and skipped-vertex flags.
     * @returns Initializes this pipeline instance for subsequent draw calls.
     */
    build(borders: Triangles2DLayer): void {
        this._border = borders;
        this.createShaders();

        this.createVertexBuffers(borders);
        this.createColorUniformBindGroup();
        this.createCameraUniformBindGroup();

        this.updateVertexBuffers(borders);
        this.updateColorUniforms(borders);

        this.createPipeline();
    }

    /**
     * Creates the shader modules used by the border pipeline.
     *
     * @returns Compiles the WGSL vertex and fragment shader sources into GPU
     * shader modules stored on this instance.
     */
    createShaders(): void {
        // Vertex shader
        const vsmDesc = {
            code: linesVertexSource,
        };
        this._vertModule = this._renderer.device.createShaderModule(vsmDesc);

        // Fragment shader
        const fsmDesc = {
            code: linesFragmentSource,
        };
        this._fragModule = this._renderer.device.createShaderModule(fsmDesc);
    }

    /**
     * Allocates GPU buffers sized for the current border data.
     *
     * Buffer sizes are derived directly from the current layer arrays. If the
     * layer data changes size later, callers must ensure buffers are recreated
     * before uploading larger payloads.
     *
     * @param borders Triangle layer supplying the border arrays used to size
     * the position, index, and skipped buffers.
     * @returns Creates GPU buffers for subsequent uploads and draw calls.
     */
    createVertexBuffers(borders: Triangles2DLayer): void {
        // vertex data
        this._positionBuffer = this._renderer.device.createBuffer({
            label: 'Position buffer',
            size: borders.borderPosition.length * 4,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE,
        });

        // vertex data
        this._borderIndicesBuffer = this._renderer.device.createBuffer({
            label: 'Primitive indices buffer',
            size: borders.borderIndices.length * 4,
            usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE,
        });

        // vertex data
        this._skippedBuffer = this._renderer.device.createBuffer({
            label: 'Skipped data buffer',
            size: borders.borderSkippedVertices.length * 4,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE,
        });
    }

    /**
     * Uploads the current border arrays into the pipeline's GPU buffers.
     *
     * The method reuses cached typed arrays when possible via base-pipeline
     * synchronization helpers, then writes the synchronized data to the GPU
     * queue for the position, index, and skipped buffers.
     *
     * @param borders Triangle layer supplying border positions, edge indices,
     * and skipped-vertex flags.
     * @returns Updates the GPU-side buffer contents used by rendering.
     */
    updateVertexBuffers(borders: Triangles2DLayer): void {
        this._positionData = this._syncFloatData(this._positionData, borders.borderPosition);
        this._indicesData = this._syncUintData(this._indicesData, borders.borderIndices);
        this._renderer.device.queue.writeBuffer(this._positionBuffer, 0, this._positionData);
        this._renderer.device.queue.writeBuffer(this._borderIndicesBuffer, 0, this._indicesData);
        this.updateWideAdjacency();
        this.updatePickingIds();
        this.updateFeatureState(borders);
    }

    private updateWideAdjacency(): void {
        if (!this._wideAdjacencyBuffer) return;
        const { borderIndices: indices, borderPosition: positions } = this._border;
        const vertexCount = positions.length / 2;
        const adjacency = new Uint32Array(vertexCount * 2);
        for (let i = 0; i < vertexCount; i++) {
            adjacency[i * 2] = i;
            adjacency[i * 2 + 1] = i;
        }
        for (let i = 0; i < indices.length; i += 2) {
            const start = indices[i], end = indices[i + 1];
            if (positions[start * 2] === positions[end * 2] && positions[start * 2 + 1] === positions[end * 2 + 1]) continue;
            adjacency[start * 2 + 1] = end;
            adjacency[end * 2] = start;
        }
        this._renderer.device.queue.writeBuffer(this._wideAdjacencyBuffer, 0, adjacency);
        this._wideComponents = this._border.borderComponents.map((component, index) => ({
            nPoints: component.nPoints, featureIndex: this._border.components[index]?.featureIndex,
        }));
    }

    private prepareWideBuffers(): void {
        if (this._wideLayout) return;
        const { device } = this._renderer;
        this._wideSizeBuffer = device.createBuffer({
            label: 'Polygon border width', size: this._wideSizeData.byteLength,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        this._wideAdjacencyBuffer = device.createBuffer({
            label: 'Polygon border adjacency', size: this._positionBuffer.size,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        this.updateWideAdjacency();
        this._wideStyle = new VertexFeatureStyle(device, this._border.borderPosition.length / 2, 'borderWidth', 'strokeColor');
        this._wideLayout = device.createBindGroupLayout({
            entries: Array.from({ length: 6 }, (_, binding) => ({ binding, visibility: GPUShaderStage.VERTEX,
                buffer: { type: binding === 0 ? 'uniform' : 'read-only-storage' } })),
        });
        this._wideVertexModule = device.createShaderModule({ code: wideLinesVertexSource });
    }

    private createWidePipeline(picking: boolean): GPURenderPipeline {
        this.prepareWideBuffers();
        const { device, sampleCount, canvasFormat } = this._renderer;
        const layouts = [this._renderInfoBindGroupLayout, this._cameraBindGroupLayout, this._wideLayout!];
        if (picking) {
            const pickLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX,
                buffer: { type: 'read-only-storage' } }] });
            this._pickIds = device.createBuffer({ label: 'Polygon border picking IDs', size: this._borderIndicesBuffer.size / 2,
                usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
            this._pickBindings = device.createBindGroup({ layout: pickLayout, entries: [{ binding: 0, resource: { buffer: this._pickIds } }] });
            this.updatePickingIds();
            layouts.push(pickLayout);
        }
        const renderTarget: GPUColorTargetState = { format: canvasFormat, blend: {
                color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
                alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        } };
        return device.createRenderPipeline({
            label: picking ? 'Pipeline polygon border picking' : 'Pipeline wide polygon border',
            layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
            vertex: { module: this._wideVertexModule!, entryPoint: picking ? 'pick' : 'main' },
            fragment: { module: this._fragModule, entryPoint: picking ? 'pick' : 'main', targets: [picking ? { format: 'rgba8unorm' } : renderTarget] },
            primitive: { topology: 'triangle-list' },
            depthStencil: { depthWriteEnabled: false, depthCompare: 'always', format: 'depth32float' },
            multisample: { count: picking ? 1 : sampleCount },
        });
    }

    private updatePickingIds(): void {
        if (!this._pickIds) return;
        const ids = new Uint32Array(this._pickIds.size / Uint32Array.BYTES_PER_ELEMENT);
        let start = 0;
        for (const [index, { nLines }] of this._border.borderComponents.entries()) {
            if (index < this._border.components.length) ids.fill(index + 1, start, nLines);
            start = nLines;
        }
        this._renderer.device.queue.writeBuffer(this._pickIds, 0, ids);
    }

    private updateWideStyle(info: Triangles2DLayer['layerRenderInfo']): void {
        if (!this._wideStyle) return;
        this._wideStyle.update({ components: this._wideComponents, layerRenderInfo: info });
        const style = this._wideStyle.buffer;
        if (style === this._boundStyle) return;
        this._boundStyle = style;
        const buffers = [this._wideSizeBuffer!, this._positionBuffer, this._borderIndicesBuffer,
            this._skippedBuffer, this._wideAdjacencyBuffer!, style];
        this._wideBindGroup = this._renderer.device.createBindGroup({
            layout: this._wideLayout!, entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
        });
    }

    /** Hides borders without reuploading their geometry. */
    updateFeatureState(borders: Triangles2DLayer): void {
        this._skippedData = this._syncFloatData(this._skippedData, borders.borderSkippedVertices);
        this._renderer.device.queue.writeBuffer(this._skippedBuffer, 0, this._skippedData);
    }

    /**
     * Creates the WebGPU render pipeline used to draw borders.
     *
     * The pipeline renders indexed `line-list` primitives, uses the renderer's
     * multisample configuration, disables depth writes while still participating
     * in depth testing, and binds the shared render-info and camera uniform
     * layouts inherited from the base pipeline.
     *
     * @returns Stores the created render pipeline on this instance.
     */
    createPipeline(): void {
        // Vertex data
        const positionAttribDesc: GPUVertexAttribute = {
            shaderLocation: 0, // [[location(0)]]
            offset: 0,
            format: 'float32x2',
        };

        const positionBufferDesc: GPUVertexBufferLayout = {
            attributes: [positionAttribDesc],
            arrayStride: 4 * 2, // sizeof(float) * 2
            stepMode: 'vertex',
        };

        const skippedAttribDesc: GPUVertexAttribute = {
            shaderLocation: 3, // [[location(3)]]
            offset: 0,
            format: 'float32',
        };

        const skippedBufferDesc: GPUVertexBufferLayout = {
            attributes: [skippedAttribDesc],
            arrayStride: 4 * 1, // sizeof(float) * 3
            stepMode: 'vertex',
        };

        // Vertex Shader
        const vertex: GPUVertexState = {
            module: this._vertModule,
            entryPoint: 'main',
            buffers: [positionBufferDesc, skippedBufferDesc],
        };

        // Fragment Shader
        const fragment: GPUFragmentState = {
            module: this._fragModule,
            entryPoint: 'main',
            targets: [
                {
                    format: this._renderer.canvasFormat,
                    blend: {
                        color: {
                            srcFactor: 'one',
                            dstFactor: 'one-minus-src-alpha',
                        },
                        alpha: {
                            srcFactor: 'one',
                            dstFactor: 'one-minus-src-alpha'
                        },
                    },
                },
            ],
        };

        // Rasterization
        const primitive: GPUPrimitiveState = {
            topology: 'line-list'
        };

        // Antialising
        const multisample: GPUMultisampleState = {
            count: this._renderer.sampleCount,
        };

        // Depth test
        const depthStencil: GPUDepthStencilState = {
            depthWriteEnabled: false,
            depthCompare: 'always',
            format: 'depth32float',
        };

        // Uniform Data
        const pipelineLayoutDesc = {
            bindGroupLayouts: [this._renderInfoBindGroupLayout, this._cameraBindGroupLayout],
        };

        // Pipeline
        const layout = this._renderer.device.createPipelineLayout(pipelineLayoutDesc);
        const pipelineDesc: GPURenderPipelineDescriptor = {
            layout,
            vertex,
            fragment,
            primitive,
            depthStencil,
            multisample,
            label: 'Pipeline border flat',
        };
        this._pipeline = this._renderer.device.createRenderPipeline(pipelineDesc);
    }

    /**
     * Encodes a render pass for the current triangle borders.
     *
     * The method updates camera uniforms for the current frame, binds the
     * pipeline, vertex buffers, index buffer, and uniform bind groups, then
     * issues an indexed draw only when the border index buffer contains at
     * least one index.
     *
     * @param camera Camera whose current view and projection state should be
     * uploaded before drawing.
     * @param passEncoder Active render-pass encoder that receives the draw
     * commands.
     * @returns Encodes draw commands into the provided render pass when border
     * indices are available; otherwise, no draw call is issued.
     */
    renderPass(camera: Camera, passEncoder: GPURenderPassEncoder, picking = false): void {
        const indexCount = this._borderIndicesBuffer.size / Uint32Array.BYTES_PER_ELEMENT;
        if (indexCount === 0) return;
        const info = this._border.layerRenderInfo;
        if (picking && (info.strokeOpacity ?? 1) <= 0) return;
        const style = info.featureStyle;
        const hasStyledBorder = info.borderWidth !== undefined || style?.opacity || style?.strokeColor || style?.borderWidth;
        if (picking || hasStyledBorder) {
            const pixels = !hasStyledBorder || info.borderUnits !== 'meters';
            const width = info.borderWidth ?? (pixels ? 1 / (this._renderer.devicePixelRatio || 1) : 1);
            const defaultWidth = Number.isFinite(width) ? Math.max(0, width) : 0;
            if (defaultWidth === 0 && !style?.borderWidth) return;
            const pipeline = picking ? this._pickPipeline ??= this.createWidePipeline(true) : this._widePipeline ??= this.createWidePipeline(false);
            if (picking && this._pickRevision !== this._border.pickingRevision) {
                this._pickRevision = this._border.pickingRevision;
                this.updateColorUniforms(this._border);
                this.updateFeatureState(this._border);
            }
            updateSizeUniform(this._renderer.device.queue, this._wideSizeBuffer!, this._wideSizeData, defaultWidth, pixels, camera);
            this.updateWideStyle(info);
            this.updateCameraUniforms(camera);
            passEncoder.setPipeline(pipeline);
            passEncoder.setBindGroup(0, this._renderInfoBindGroup);
            passEncoder.setBindGroup(1, this._cameraBindGroup);
            passEncoder.setBindGroup(2, this._wideBindGroup!);
            if (picking) passEncoder.setBindGroup(3, this._pickBindings!);
            passEncoder.draw(12, indexCount / 2);
            return;
        }
        this.updateWideStyle(info);
        // sets the current pipeline
        passEncoder.setPipeline(this._pipeline);

        // updates camera
        this.updateCameraUniforms(camera);

        // sets the vertex buffers
        passEncoder.setVertexBuffer(0, this._positionBuffer);
        passEncoder.setVertexBuffer(1, this._skippedBuffer);

        // sets primitive indices buffer
        passEncoder.setIndexBuffer(this._borderIndicesBuffer, 'uint32');

        // sets the uniform buffers
        passEncoder.setBindGroup(0, this._renderInfoBindGroup);
        passEncoder.setBindGroup(1, this._cameraBindGroup);

        passEncoder.drawIndexed(indexCount);
    }

}
