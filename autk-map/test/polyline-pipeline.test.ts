import type { FeatureCollection } from 'geojson';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Camera, PolylineBuilder, ColorMapDomainStrategy, ColorMapInterpolator } from '@urban-toolkit/autk-core';
import { PolylineLayer } from '../src/layer-polyline';
import { PipelinePolyline } from '../src/pipeline-polyline';
import { DEFAULT_LINE_WIDTH } from '../src/types-layers';
import { mockVectorPass, mockVectorRenderer, stubGpuConstants } from './mock-vector-renderer';

beforeEach(stubGpuConstants);
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function fixture() {
    const source: FeatureCollection = { type: 'FeatureCollection', features: [
        { type: 'Feature', id: 'a', geometry: { type: 'LineString', coordinates: [[0, 0], [10, 0]] }, properties: {} },
        { type: 'Feature', id: 'b', geometry: { type: 'LineString', coordinates: [[0, 10], [10, 10]] }, properties: {} },
    ] };
    const data = PolylineBuilder.build(source, [0, 0]);
    const layer = new PolylineLayer({ id: 'roads', typeLayer: 'roads' }, {
        opacity: 1, polylinesWidthByComponent: new Float32Array([20, 7]),
        colormap: { config: { interpolator: ColorMapInterpolator.SEQ_REDS, domainSpec: { type: ColorMapDomainStrategy.MIN_MAX } } },
    }, { geometry: data.geometry, components: data.components, polylineAttributes: data.attributes,
        thematic: [{ value: 2, valid: 1 }, { value: 5, valid: 1 }] });
    return { layer, ...mockVectorRenderer() };
}

describe('shader-expanded polyline GPU boundary', () => {
    it('uses identical expansion for visible and picking pipelines and correct attribute strides', () => {
        const { layer, device, renderer } = fixture();
        new PipelinePolyline(renderer).build(layer);
        new PipelinePolyline(renderer, true).build(layer);
        const [visible, picking] = device.createRenderPipeline.mock.calls.map(call => call[0]);
        const expansion = (source: string) => source.slice(0, source.indexOf('@group'));
        expect(expansion(visible.vertex.module.code)).toBe(expansion(picking.vertex.module.code));
        expect(visible.vertex.module.code).toMatch(/denominator\s*>=\s*0\.25/);
        expect(picking.fragment.module.code).toContain('discard');
        for (const pipeline of [visible, picking]) {
            const buffers: GPUVertexBufferLayout[] = pipeline.vertex.buffers;
            const stride = (location: number) => buffers.find(buffer =>
                Array.from(buffer.attributes).some(attribute => attribute.shaderLocation === location))?.arrayStride;
            expect([stride(0), stride(4), stride(5)]).toEqual([8, 4, 16]);
            expect(stride(9)).toBe(0); // Constant default style is shared by every vertex.
        }
        expect(visible.layout.bindGroupLayouts[2].entries[1].buffer.type).toBe('read-only-storage');
        expect(visible.multisample.count).toBe(4);
        expect(picking.multisample.count).toBe(1);
        for (const pipeline of [visible, picking]) {
            expect(pipeline.depthStencil).toEqual({ format: 'depth32float', depthWriteEnabled: false, depthCompare: 'always' });
        }
    });

    it('uploads OSM defaults once and only uniforms for explicit width changes in both passes', () => {
        const { layer, renderer, uploads } = fixture();
        const visible = new PipelinePolyline(renderer);
        const picking = new PipelinePolyline(renderer, true);
        const camera = new Camera();
        const pass = mockVectorPass() as unknown as GPURenderPassEncoder;
        visible.build(layer);
        picking.build(layer);
        const defaultWidths = uploads.find(upload => upload.label === 'Polyline default widths')!.data;
        expect(defaultWidths).toEqual([...Array(10).fill(20), ...Array(10).fill(7)]);
        uploads.length = 0;
        layer.updateLayerRenderInfo({ polylinesWidth: 12 });
        picking.renderPass(camera, pass);
        visible.renderPass(camera, pass);
        const writes = uploads.filter(upload => !upload.label.includes('matrix'));
        expect(writes.map(({ label, data }) => [label, data[0]])).toEqual([
            ['Polyline width override', 12], ['Polyline width override', 12],
        ]);
        expect(pass.drawIndexed).toHaveBeenCalledTimes(2);
    });

    it('uses the centralized generic width when no width is supplied to the renderer', () => {
        const { layer, renderer, uploads } = fixture();
        layer.updateLayerInfo({ typeLayer: 'polylines' });
        layer.updateLayerRenderInfo({ polylinesWidthByComponent: undefined });
        const pipeline = new PipelinePolyline(renderer);
        pipeline.build(layer);
        expect(uploads.find(upload => upload.label === 'Polyline default widths')!.data).toEqual(Array(20).fill(DEFAULT_LINE_WIDTH));
        layer.updateLayerRenderInfo({ polylinesWidth: 24 });
        pipeline.renderPass(new Camera(), mockVectorPass() as unknown as GPURenderPassEncoder);
        expect(uploads.findLast(upload => upload.label === 'Polyline width override')?.data[0]).toBe(24);
    });

    it('reads the hover mask once per visible upload and never for picking', () => {
        const { layer, renderer, uploads } = fixture();
        const visible = new PipelinePolyline(renderer);
        const picking = new PipelinePolyline(renderer, true);
        visible.build(layer);
        picking.build(layer);
        layer.setSelection([0]);
        layer.setHoveredIds([0, 1]);
        const indexed = new Set(layer.indices);
        const mask = vi.spyOn(layer, 'highlightedVertices', 'get');

        visible.updateVertexBuffers(layer);
        expect(mask).toHaveBeenCalledOnce();
        expect(uploads.findLast(upload => upload.label === 'Polyline feature state')!.data.filter((_, i) => i % 4 === 1))
            .toEqual(Array.from({ length: 20 }, (_, i) => indexed.has(i) ? 2 : 0));

        picking.updateVertexBuffers(layer);
        expect(mask).toHaveBeenCalledOnce();

        layer.setHoveredIds([]);
        visible.updateVertexBuffers(layer);
        expect(uploads.findLast(upload => upload.label === 'Polyline feature state')!.data.filter((_, i) => i % 4 === 1))
            .toEqual(Array.from({ length: 20 }, (_, i) => i < 10 && indexed.has(i) ? 1 : 0));
    });

    it('encodes feature IDs and skip masks for indexed picking vertices', () => {
        const { layer, renderer, uploads } = fixture();
        layer.setSkipped([1]);
        const picking = new PipelinePolyline(renderer, true);
        picking.build(layer);
        const state = uploads.find(upload => upload.label === 'Polyline feature state')!.data;
        expect(state.slice(0, 4)).toEqual([Math.fround(1 / 255), 0, 0, 0]);
        expect(state.slice(48, 52)).toEqual([Math.fround(2 / 255), 0, 0, 1]);
    });

    it.each([false, true])('uploads only changed feature state across passes (picking first: %s)', pickingFirst => {
        const { layer, renderer, uploads } = fixture();
        layer.createPipeline(renderer);
        const camera = { getModelViewMatrix: () => Array(16).fill(0), getProjectionMatrix: () => Array(16).fill(0) } as any;
        const pass = { setPipeline: vi.fn(), setVertexBuffer: vi.fn(), setIndexBuffer: vi.fn(), setBindGroup: vi.fn(), drawIndexed: vi.fn() } as any;
        const visible = () => layer.renderPass(camera, pass);
        const picking = () => layer.renderPickingPass(camera, pass);
        const draw = () => {
            if (pickingFirst) { picking(); visible(); } else { visible(); picking(); }
        };
        const state = () => uploads.filter(upload => upload.label === 'Polyline feature state').map(upload => upload.data);
        const onChange = vi.fn();
        layer.setChangeListener(onChange);
        draw(); // Flush initial uniforms.

        uploads.length = 0;
        layer.toggleHighlightedIds([0]);
        expect(onChange).toHaveBeenCalled();
        draw();
        expect(uploads.filter(upload => !upload.label.includes('matrix')).map(upload => upload.label)).toEqual(['Polyline feature state']);
        expect(state()[0][9]).toBe(1);

        uploads.length = 0;
        layer.setSelection([1]);
        layer.setHoveredIds([0]);
        draw();
        expect(state()).toHaveLength(1);
        expect(state()[0][9]).toBe(2);
        expect(state()[0][49]).toBe(1);

        for (const skipped of [[1], []]) {
            uploads.length = 0;
            layer.setSkipped(skipped);
            draw();
            expect(uploads.filter(upload => !upload.label.includes('matrix')).map(upload => upload.label))
                .toEqual(['Polyline feature state', 'Polyline feature state']);
            const [a, b] = state();
            const [colorState, pickingState] = pickingFirst ? [b, a] : [a, b];
            expect(colorState[51]).toBe(skipped.length);
            expect(pickingState.slice(48, 52)).toEqual([Math.fround(2 / 255), 0, 0, skipped.length]);
        }

        uploads.length = 0;
        draw();
        expect(state()).toEqual([]);

        layer.makeLayerDataDirty();
        draw();
        expect(uploads.filter(upload => upload.label === 'Polyline centers')).toHaveLength(2);
        expect(state()).toHaveLength(2);
    });

    it('draws centerline topology and releases all owned buffers', () => {
        const { layer, device, renderer } = fixture();
        const pipeline = new PipelinePolyline(renderer, true);
        pipeline.build(layer);
        const pass = { setPipeline: vi.fn(), setVertexBuffer: vi.fn(), setIndexBuffer: vi.fn(), setBindGroup: vi.fn(), drawIndexed: vi.fn() };
        pipeline.renderPass({ getModelViewMatrix: () => Array(16).fill(0), getProjectionMatrix: () => Array(16).fill(0) } as any, pass as any);
        expect(pass.drawIndexed).toHaveBeenCalledWith(layer.indices.length);
        pipeline.destroy();
        for (const result of device.createBuffer.mock.results) {
            expect(result.value.destroy).toHaveBeenCalledOnce();
        }
    });
});
