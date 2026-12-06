/**
 * @module PointSymbol
 * GPU uniforms and marker texture that describe how a point layer's symbols look.
 *
 * A sprite layer owns one `PointSymbol` and shares it between its visible and
 * picking pipelines. Each frame `update` packs the point radius, viewport size,
 * size units, marker size and anchor, stroke color and width, and the fill,
 * layer and stroke opacities into a 16-float uniform that matches the
 * `PointStyle` struct in `shaders/point-symbol.wgsl`. Points are drawn as
 * circles unless the layer sets `pointMarker`; then they are drawn as a bitmap,
 * either the caller's image or a built-in pin, always sized in CSS pixels.
 */

import type { Camera } from '@urban-toolkit/autk-core';
import { DEFAULT_POINT_MARKER_SIZE, type LayerRenderInfo } from './types-layers';
import { symbolViewport } from './screen-units';

/** Draws the built-in 48 × 48 map pin used when a marker has no image. */
function makeDefaultPin(): OffscreenCanvas | HTMLCanvasElement {
    const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(48, 48) : document.createElement('canvas');
    canvas.width = canvas.height = 48;
    const context = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    if (!context) return canvas;
    context.beginPath();
    context.moveTo(24, 46);
    context.bezierCurveTo(18, 38, 8, 27, 8, 19);
    context.arc(24, 19, 16, Math.PI, 0);
    context.bezierCurveTo(40, 27, 30, 38, 24, 46);
    context.closePath();
    context.fillStyle = '#2879cc';
    context.fill();
    context.lineWidth = 2;
    context.strokeStyle = '#ffffff';
    context.stroke();
    context.beginPath();
    context.arc(24, 19, 6, 0, Math.PI * 2);
    context.fillStyle = '#ffffff';
    context.fill();
    return canvas;
}

type MarkerImage = ImageBitmap | OffscreenCanvas | HTMLCanvasElement;

/** Shared point size and marker resources for the visible and picking passes. */
export class PointSymbol {
    /** Bind group layout: uniform at binding 0, marker texture at 1, sampler at 2. */
    readonly layout: GPUBindGroupLayout;
    private readonly buffer: GPUBuffer;
    private readonly sampler: GPUSampler;
    /** 1 × 1 placeholder bound when there is no marker image. */
    private readonly emptyTexture: GPUTexture;
    private imageTexture?: GPUTexture;
    private image?: MarkerImage;
    private defaultImage?: OffscreenCanvas | HTMLCanvasElement;
    /** CPU copy of the uniform, used to skip unchanged uploads. */
    private readonly data = new Float32Array(16);
    /** Bind group for the current marker texture. Replaced when the image changes. */
    bindings: GPUBindGroup;

    /**
     * Creates the uniform buffer, sampler and an empty marker binding.
     * @param device GPU device.
     */
    constructor(private readonly device: GPUDevice) {
        this.buffer = device.createBuffer({ label: 'Point symbol dimensions', size: this.data.byteLength,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        this.sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
        this.emptyTexture = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING });
        this.layout = device.createBindGroupLayout({ entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        ] });
        this.bindings = this.bind(this.emptyTexture);
    }

    private bind(texture: GPUTexture): GPUBindGroup {
        return this.device.createBindGroup({ layout: this.layout, entries: [
            { binding: 0, resource: { buffer: this.buffer } },
            { binding: 1, resource: texture.createView() },
            { binding: 2, resource: this.sampler },
        ] });
    }

    /**
     * Uploads the layer's symbol settings and, when the marker image changes,
     * copies it into a new texture and rebuilds `bindings`.
     * @param camera Camera whose CSS viewport sizes pixel-unit symbols.
     * @param radius Layer point radius. Per-feature sizes replace it in the shader.
     * @param info Layer render settings: marker, size units, stroke and opacities.
     * @throws Rethrows the error from copying the marker image to the GPU, after
     * releasing the new texture.
     */
    update(camera: Camera, radius: number, info: LayerRenderInfo): void {
        const marker = info.pointMarker;
        const [width, height] = marker?.size ?? DEFAULT_POINT_MARKER_SIZE;
        const [anchorX, anchorY] = marker?.anchor ?? [0.5, marker?.image ? 0.5 : 1];
        // A marker with an invalid size or anchor, or an empty image, falls back to circles.
        const validSize = width > 0 && height > 0 && [width, height, anchorX, anchorY].every(Number.isFinite);
        const source = validSize && marker ? marker.image ?? (this.defaultImage ??= makeDefaultPin()) : undefined;
        const image = source?.width && source.height ? source : undefined;
        if (image !== this.image) {
            let texture: GPUTexture | undefined;
            if (image) {
                const size = [image.width, image.height];
                texture = this.device.createTexture({ label: 'Point marker image', size, format: 'rgba8unorm',
                    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
                try {
                    this.device.queue.copyExternalImageToTexture({ source: image }, { texture, premultipliedAlpha: true }, size);
                } catch (error) {
                    texture.destroy();
                    throw error;
                }
            }
            const previous = this.imageTexture;
            this.imageTexture = texture;
            this.image = image;
            this.bindings = this.bind(texture ?? this.emptyTexture);
            previous?.destroy();
        }

        // Marker images are always sized in CSS pixels.
        const pixels = Boolean(image) || info.sizeUnits === 'pixels';
        const stroke = info.strokeColor ?? { r: 0, g: 0, b: 0, alpha: 1 };
        const strokeWidth = Number.isFinite(info.pointStrokeWidth) ? Math.max(0, info.pointStrokeWidth!) : 0;
        const [viewportWidth, viewportHeight] = symbolViewport(camera);
        // Layout matches PointStyle: size, marker, strokeColor, shape (stroke width and opacities).
        const values = [radius, Math.max(viewportWidth, 1), Math.max(viewportHeight, 1), Number(pixels),
            image ? width : 0, image ? height : 0, image ? anchorX : 0, image ? anchorY : 0,
            stroke.r / 255, stroke.g / 255, stroke.b / 255, stroke.alpha, strokeWidth,
            info.fillOpacity ?? 1, info.opacity, info.strokeOpacity ?? 1].map(Math.fround);
        if (values.every((value, index) => value === this.data[index])) return;
        this.data.set(values);
        this.device.queue.writeBuffer(this.buffer, 0, this.data);
    }

    /** Releases the uniform buffer and textures. */
    destroy(): void {
        this.buffer.destroy();
        this.emptyTexture.destroy();
        this.imageTexture?.destroy();
    }
}
