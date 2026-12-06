/**
 * @module VertexFeatureStyle
 * GPU buffer of per-feature styles expanded to one row per vertex or instance.
 *
 * A layer's `renderInfo.featureStyle` holds one value per source feature. The
 * render pipelines (triangles, lines, polygon borders, points and their picking
 * passes) need those values per vertex, so this class writes one row for every
 * vertex of every component, looking up the component's source feature. Each
 * row is `[size, opacity, r, g, b, a]`; point layers append
 * `[strokeWidth, 0, r, g, b, a]` for the outline. A negative size, stroke width
 * or alpha tells the shader to use the layer's own value. Most pipelines bind
 * the buffer as vertex data; the wide polygon border shader reads it as storage.
 *
 * When a layer has no per-feature style, the class falls back to a single
 * default row that every vertex shares through a zero array stride, so
 * unstyled layers pay for no per-vertex buffer.
 */

import type { LayerFeatureStyle, LayerRenderInfo } from './types-layers';

/** The parts of a layer this class reads. Component `nPoints` values are cumulative end offsets. */
type StyleLayer = { components: readonly { nPoints: number; featureIndex?: number }[]; layerRenderInfo: LayerRenderInfo };
type SizeChannel = 'pointSize' | 'pointStrokeWidth' | 'polylinesWidth' | 'borderWidth' | undefined;
type ColorChannel = 'color' | 'strokeColor';

/** Row meaning "use the layer style": size -1, opacity 1, color alpha -1. */
const defaultStyle = [-1, 1, 0, 0, 0, -1];

/** Expands sparse source-feature styles into consecutive component vertices. */
export class VertexFeatureStyle {
    private readonly defaultBuffer: GPUBuffer;
    private styledBuffer?: GPUBuffer;
    private data?: Float32Array<ArrayBuffer>;
    private style: LayerFeatureStyle | undefined;
    private components: StyleLayer['components'] | undefined;

    /**
     * Creates the shared default row.
     * @param device GPU device.
     * @param count Number of vertices or instances the styled buffer must hold.
     * @param size Feature style channel written as the row's size, if any.
     * @param color Feature style channel written as the row's color.
     */
    constructor(private readonly device: GPUDevice, private readonly count: number, private readonly size?: SizeChannel, private readonly color: ColorChannel = 'color') {
        const fallback = new Float32Array(size === 'pointSize' ? [...defaultStyle, ...defaultStyle] : defaultStyle);
        this.defaultBuffer = device.createBuffer({
            label: 'Default feature style', size: fallback.byteLength,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        device.queue.writeBuffer(this.defaultBuffer, 0, fallback);
    }

    /** The per-vertex buffer after a styled `update`, otherwise the default row. */
    get buffer(): GPUBuffer { return this.styledBuffer ?? this.defaultBuffer; }

    /**
     * Refreshes the buffer from the layer's feature style.
     * The data is rewritten only when the style or components object changes
     * identity, so callers must replace rather than mutate them.
     * @param layer Layer whose `featureStyle` and components are read.
     * @returns Whether to use the per-vertex layout. Otherwise one default row is shared by the layer.
     */
    update(layer: StyleLayer): boolean {
        const { featureStyle: style } = layer.layerRenderInfo;
        const { components } = layer;
        const hasOutline = this.size === 'pointSize';
        const outline = hasOutline && (style?.pointStrokeWidth || style?.strokeColor);
        const count = hasOutline ? 12 : 6;
        const active = Boolean(style && (style.opacity || style[this.color] || this.size && style[this.size] || outline));
        if (!active) {
            this.styledBuffer?.destroy();
            this.styledBuffer = undefined;
            this.data = undefined;
            this.style = undefined;
            this.components = undefined;
            return false;
        }
        if (style === this.style && components === this.components) return true;
        this.style = style;
        this.components = components;
        const data = this.data ??= new Float32Array(this.count * count);
        this.styledBuffer ??= this.device.createBuffer({ label: 'Per-vertex feature style', size: Math.max(count * 4, data.byteLength),
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        let start = 0;
        for (const [componentIndex, component] of components.entries()) {
            const index = component.featureIndex ?? componentIndex;
            const size = this.size ? style?.[this.size]?.[index] : undefined;
            const alpha = style?.opacity?.[index];
            const color = style?.[this.color]?.[index];
            const width = style?.pointStrokeWidth?.[index];
            const stroke = style?.strokeColor?.[index];
            // Invalid or missing values fall back to the layer style (-1) or full opacity.
            const resolvedSize = size === undefined || !Number.isFinite(Math.fround(size)) || size < 0 ? -1 : size;
            const opacity = alpha === undefined || !Number.isFinite(alpha) ? 1 : Math.min(Math.max(alpha, 0), 1);
            const resolvedWidth = width === undefined || !Number.isFinite(Math.fround(width)) || width < 0 ? -1 : width;
            for (let vertex = start; vertex < component.nPoints; vertex++) {
                const offset = vertex * count;
                data[offset] = resolvedSize;
                data[offset + 1] = opacity;
                data[offset + 2] = (color?.r ?? 0) / 255;
                data[offset + 3] = (color?.g ?? 0) / 255;
                data[offset + 4] = (color?.b ?? 0) / 255;
                data[offset + 5] = color?.alpha ?? -1;
                if (hasOutline) {
                    data[offset + 6] = resolvedWidth;
                    data[offset + 7] = 0;
                    data[offset + 8] = (stroke?.r ?? 0) / 255;
                    data[offset + 9] = (stroke?.g ?? 0) / 255;
                    data[offset + 10] = (stroke?.b ?? 0) / 255;
                    data[offset + 11] = stroke?.alpha ?? -1;
                }
            }
            start = component.nPoints;
        }
        this.device.queue.writeBuffer(this.styledBuffer, 0, data);
        return true;
    }

    /** Releases both GPU buffers. */
    destroy(): void {
        this.styledBuffer?.destroy();
        this.defaultBuffer.destroy();
    }

    /**
     * Vertex buffer layout for the style buffer.
     * @param styled Result of `update`. When `false`, the stride is 0 so every vertex reads the default row.
     * @param sizeLocation Shader location of the `[size, opacity]` pair.
     * @param colorLocation Shader location of the RGBA color, if the shader reads it.
     * @param stepMode `vertex`, or `instance` for instanced point sprites.
     * @param outline Shader locations of the `[strokeWidth, 0]` pair and stroke color, for point layers.
     * @returns The layout to pass to the render pipeline.
     */
    static layout(styled: boolean, sizeLocation: number, colorLocation?: number, stepMode: GPUVertexStepMode = 'vertex',
        outline?: readonly [sizeLocation: number, colorLocation: number]): GPUVertexBufferLayout {
        return {
            arrayStride: styled ? (outline ? 48 : 24) : 0, stepMode,
            attributes: [
                { shaderLocation: sizeLocation, offset: 0, format: 'float32x2' },
                ...(colorLocation === undefined ? [] : [{ shaderLocation: colorLocation, offset: 8, format: 'float32x4' as const }]),
                ...(outline ? [{ shaderLocation: outline[0], offset: 24, format: 'float32x2' as const },
                    { shaderLocation: outline[1], offset: 32, format: 'float32x4' as const }] : []),
            ],
        };
    }
}
