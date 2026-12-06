import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ColorMapDomainStrategy, ColorMapInterpolator } from '@urban-toolkit/autk-core';
import { SpriteLayer } from '../src/layer-sprite';
import { PipelineTriangleFlat } from '../src/pipeline-triangle-flat';
import { PipelineTriangleBorder } from '../src/pipeline-triangle-border';
import { PipelineTriangleRaster } from '../src/pipeline-triangle-raster';
import { PipelineTrianglePicking } from '../src/pipeline-triangle-picking';
import { PipelineBuildingSSAO } from '../src/pipeline-triangle-ssao';
import { FlatMapRenderPath } from '../src/map-flat';
import { Triangles3DLayer } from '../src/layer-triangles3D';
import { mockVectorRenderer, stubGpuConstants } from './mock-vector-renderer';

beforeEach(stubGpuConstants);
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('map depth policies', () => {
    it.each([PipelineTriangleFlat, PipelineTriangleBorder, PipelineTriangleRaster].map(Constructor => ({ name: Constructor.name, Constructor })))(
        '$name draws 2D primitives without competing through depth', ({ Constructor }) => {
            const { device, renderer } = mockVectorRenderer();
            const pipeline = new Constructor(renderer) as any;
            pipeline.createPipeline();
            expect(device.createRenderPipeline.mock.calls[0][0].depthStencil).toEqual({
                format: 'depth32float', depthWriteEnabled: false, depthCompare: 'always',
            });
        },
    );

    it('draws and picks 2D points without competing through depth', () => {
        const { device, renderer } = mockVectorRenderer();
        const layer = new SpriteLayer({ id: 'points', typeLayer: 'points' }, {
            opacity: 1,
            colormap: { config: { interpolator: ColorMapInterpolator.SEQ_REDS, domainSpec: { type: ColorMapDomainStrategy.MIN_MAX } } },
        }, { geometry: [], components: [], pointInstances: new Float32Array() });
        layer.createPipeline(renderer);
        expect(device.createRenderPipeline).toHaveBeenCalledTimes(2);
        for (const [descriptor] of device.createRenderPipeline.mock.calls) {
            expect(descriptor.depthStencil).toEqual({ format: 'depth32float', depthWriteEnabled: false, depthCompare: 'always' });
        }
    });

    it.each([2, 3])('keeps physical depth for 3D picking only (dimension %s)', dimension => {
        const { device, renderer } = mockVectorRenderer();
        const pipeline = new PipelineTrianglePicking(renderer, dimension) as any;
        pipeline.createPipeline();
        expect(device.createRenderPipeline.mock.calls[0][0].depthStencil).toEqual({
            format: 'depth32float', depthWriteEnabled: dimension === 3,
            depthCompare: dimension === 3 ? 'greater-equal' : 'always',
        });
    });

    it('retains nearest-surface depth for building geometry', () => {
        const { device, renderer } = mockVectorRenderer();
        new PipelineBuildingSSAO(renderer).createPipeline01();
        expect(device.createRenderPipeline.mock.calls[0][0].depthStencil).toEqual({
            format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater-equal',
        });
    });

    it('allocates camera matrix bindings without a layer-height uniform', () => {
        const { device, renderer } = mockVectorRenderer();
        new PipelineTriangleFlat(renderer).createCameraUniformBindGroup();
        expect(device.createBuffer.mock.calls.map(([buffer]) => buffer.size)).toEqual([64, 64]);
        expect(device.createBindGroupLayout.mock.calls[0][0].entries.map((entry: any) => entry.binding)).toEqual([0, 1]);
        expect(device.createBindGroup.mock.calls[0][0].entries.map((entry: any) => entry.binding)).toEqual([0, 1]);
    });
});

it('draws the sorted 2D stack before compositing buildings, regardless of their position in the list', () => {
    const calls: string[] = [];
    const layer = (id: string) => ({
        layerRenderInfo: {}, prepareRender: vi.fn(), renderPass: () => calls.push(id),
    });
    const building = Object.assign(Object.create(Triangles3DLayer.prototype), {
        _layerRenderInfo: {}, prepareRender: vi.fn(),
        renderSceneGeometry: () => calls.push('building geometry'),
    });
    vi.spyOn(PipelineBuildingSSAO, 'beginSharedGeometryPass').mockReturnValue({ end: vi.fn() } as any);
    vi.spyOn(PipelineBuildingSSAO, 'compositeSharedPass').mockImplementation(() => { calls.push('building composite'); });
    const target = {
        start: vi.fn(), beginMainRenderPass: () => ({ end: vi.fn() }), finish: vi.fn(),
    };
    const picking = { consumePendingPick: () => null, resolvePickingReadback: vi.fn() };
    const path = new FlatMapRenderPath(target as any, {} as any,
        { layers: [layer('lower'), building, layer('upper')] } as any, picking as any);
    path.renderFrame();
    expect(calls).toEqual(['building geometry', 'lower', 'upper', 'building composite']);
});
