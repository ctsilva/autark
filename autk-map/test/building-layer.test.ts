import type { FeatureCollection } from 'geojson';
import { describe, expect, it, vi } from 'vitest';
import { AutkMap } from '../src/map';
import { ColorMapDomainStrategy, ColorMapInterpolator } from '@urban-toolkit/autk-core';
import { Triangles3DLayer } from '../src/layer-triangles3D';
import { PipelineBuildingSSAO } from '../src/pipeline-triangle-ssao';
import { BuildingWallInstances } from '../src/building-wall-instances';
import type { LayerData } from '../src/types-layers';

// Invoke the real layer-creation boundary without initializing DOM/WebGPU state.
describe('multipart building mesh integration', () => {
  it('matches thematic results by stable feature ID when database export order changes', () => {
    const map = Object.create(AutkMap.prototype) as any;
    const layer = {
      layerInfo: { typeLayer: 'buildings' },
      components: [{ featureIndex: 0, featureId: 'a' }, { featureIndex: 1, featureId: 'b' }],
      layerRenderInfo: { colormap: { config: {
        interpolator: ColorMapInterpolator.SEQ_VIRIDIS,
        domainSpec: { type: ColorMapDomainStrategy.MIN_MAX },
      } } },
      loadThematic: vi.fn(() => true),
      updateLayerRenderInfo: vi.fn(),
      makeLayerDataDirty: vi.fn(),
    };
    map._layerManager = { searchByLayerId: () => layer };
    map._ui = { refreshLegend: vi.fn() };
    map.updateThematic('buildings', { property: 'properties.sjoin.count.points', collection: {
      type: 'FeatureCollection', features: [
        { type: 'Feature', id: 'b', geometry: null, properties: { sjoin: { count: { points: 5 } } } },
        { type: 'Feature', id: 'a', geometry: null, properties: { sjoin: { count: { points: 8 } } } },
      ],
    } });
    expect(layer.loadThematic).toHaveBeenCalledWith([{ value: 8, valid: 1 }, { value: 5, valid: 1 }]);
  });

  it('creates one thematic component per building, not per part', () => {
    const map = Object.create(AutkMap.prototype) as any;
    map._layerManager = { origin: [0, 0] };
    map.defaultColorMap = vi.fn(() => ({}));
    map.createLayer = vi.fn();
    map.updateThematic = vi.fn();
    const collection: FeatureCollection = {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', id: 'building-a',
        geometry: { type: 'GeometryCollection', geometries: [
          { type: 'Polygon', coordinates: [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]] },
          { type: 'Polygon', coordinates: [[[3, 0], [5, 0], [5, 2], [3, 2], [3, 0]]] },
        ] }, properties: { height: 12, parts: [{ geometryIndex: 1, height: 25 }] },
      }],
    };
    map.createBuildingsLayer('buildings', collection, 'properties.sjoin.count.points');
    expect(map.createLayer).toHaveBeenCalledOnce();
    const data = map.createLayer.mock.calls[0][2] as LayerData;
    expect(data.components).toHaveLength(1);
    expect(data.components[0].featureId).toBe('building-a');
    expect(data.thematic).toHaveLength(1);
    expect(data.geometry.every(mesh => mesh.featureIndex === 0)).toBe(true);
    expect(map.createLayer.mock.calls[0][3]).toEqual({ collection, property: 'properties.sjoin.count.points' });
  });
});

describe('building buffer updates', () => {
  function setup() {
    const components = Array.from({ length: 2000 }, (_, i) => ({ featureIndex: i, nPoints: 3, nTriangles: 1 }));
    const geometry = components.map(({ featureIndex }) => ({
      featureIndex, position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), indices: new Uint32Array([0, 1, 2]),
    }));
    const layer = new Triangles3DLayer({ id: 'test', typeLayer: 'buildings' }, { opacity: 1 } as any, { components, geometry });
    const mirror = new Float32Array(layer.highlightedVertices.length);
    const write = vi.fn((_buffer, byteOffset, data: Float32Array, offset = 0, size = data.length - offset) => {
      mirror.set(data.subarray(offset, offset + size), byteOffset / 4);
    });
    const pipeline = Object.create(PipelineBuildingSSAO.prototype);
    pipeline._renderer = { device: { queue: { writeBuffer: write } } };
    pipeline.updateVertexBuffers = vi.fn();
    pipeline.updateThematicBuffers = vi.fn();
    const pickingPipeline = { updateVertexBuffers: vi.fn() };
    Object.assign(layer, { _pipeline: pipeline, _pipelinePicking: pickingPipeline });
    const sync = () => (layer as any).syncVisibleState();
    return { layer, mirror, write, sync, pipeline, pickingPipeline };
  }

  it('uploads sparse, replaced, hovered, cleared, and dense selections faithfully', () => {
    const { layer, mirror, write, sync } = setup();
    layer.setSelection([1, 1999]);
    sync();
    expect(write.mock.calls.map(call => call[1])).toEqual([0, 23 * 1024]);
    expect(mirror).toEqual(layer.highlightedVertices);
    layer.toggleHighlightedIds([1]);
    layer.setSelection([999]);
    sync();
    expect(mirror).toEqual(layer.highlightedVertices);
    expect(mirror[3]).toBe(0);
    expect(mirror[999 * 3]).toBe(1);
    layer.setHoveredIds([999]);
    sync();
    expect(mirror[999 * 3]).toBe(2);
    layer.setSelection([]);
    layer.setHoveredIds([]);
    sync();
    expect(mirror.every(x => x === 0)).toBe(true);
    layer.setSelection(Array.from({ length: 2000 }, (_, i) => i));
    write.mockClear();
    sync();
    expect(write).toHaveBeenCalledTimes(1);
    expect(mirror.every(x => x === 1)).toBe(true);
  });

  it('writes per-vertex values and preserves both buffers on invalid input', () => {
    const { layer } = setup();
    const entries = layer.components.map((_, i) => ({ value: i / 10, valid: i % 2 }));
    expect(layer.loadThematic(entries)).toBe(true);
    for (const i of [0, 1, 1807, 1999]) {
      expect([...layer.thematic.slice(3 * i, 3 * i + 3)]).toEqual(Array(3).fill(Math.fround(i / 10)));
      expect([...layer.thematicValidity.slice(3 * i, 3 * i + 3)]).toEqual(Array(3).fill(i % 2));
    }
    const values = layer.thematic, validity = layer.thematicValidity;
    expect(layer.loadThematic([])).toBe(false);
    expect(layer.thematic).toBe(values);
    expect(layer.thematicValidity).toBe(validity);
  });

  it('coalesces recolors and still sends geometry updates to both pipelines', () => {
    const { layer, sync, pipeline, pickingPipeline } = setup();
    const revision = layer.pickingRevision;
    layer.markThematicDirty();
    layer.markThematicDirty();
    sync();
    sync();
    expect(layer.pickingRevision).toBe(revision);
    expect(pipeline.updateThematicBuffers).toHaveBeenCalledTimes(1);
    expect(pickingPipeline.updateVertexBuffers).not.toHaveBeenCalled();
    layer.markThematicDirty();
    layer.makeLayerDataDirty();
    sync();
    expect(layer.pickingRevision).toBeGreaterThan(revision);
    expect(pipeline.updateVertexBuffers).toHaveBeenCalledOnce();
    expect(pickingPipeline.updateVertexBuffers).toHaveBeenCalledOnce();
    expect(pipeline.updateThematicBuffers).toHaveBeenCalledTimes(1);
  });
});

describe('instanced building eligibility', () => {
  const geometry = { type: 'Polygon' as const, coordinates: [[[0,0],[3,0],[3,2],[0,2],[0,0]]] };
  function load(extra: Record<string, unknown>, instanced: boolean, shape: FeatureCollection['features'][number]['geometry'] = geometry,
    buildingsZeroHeight = false) {
    const map = Object.create(AutkMap.prototype) as any;
    map._layerManager = { origin: [0, 0] };
    map.defaultColorMap = () => ({});
    map.createLayer = vi.fn();
    const data: FeatureCollection = { type: 'FeatureCollection', features: [
      { type: 'Feature', id: 'flat', geometry, properties: { height: 5 } },
      { type: 'Feature', id: 'other', geometry: shape, properties: extra },
    ] };
    map.createBuildingsLayer('test', data, undefined, { instancedBuildingWalls: instanced, buildingsZeroHeight });
    return map.createLayer.mock.calls[0][2] as LayerData;
  }
  it.each([
    { height: 8, 'roof:shape': 'gabled' }, { height: 8, 'roof:shape': 'dome' },
    { height: 8, min_height: 3 }, { height: -3 }, { height: 8, parts: [{ geometryIndex: 0, levels: 4 }] },
  ])('preserves the entire mixed collection for %j', props => {
    const reference = load(props, false), candidate = load(props, true);
    expect(candidate.buildingWallEnds).toBeUndefined();
    expect(candidate).toEqual(reference);
  });
  it('preserves optional synthetic heights and retains zero-height footprints', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const reference = load({}, false, geometry, true);
      expect(load({}, true, geometry, true)).toEqual(reference);
      expect(reference.components[1].nPoints).toBeGreaterThan(0);
      expect(load({ height: 0 }, true, geometry, true).components[1].nTriangles).toBe(2);
      expect(random).toHaveBeenCalledTimes(2);
    } finally { random.mockRestore(); }
  });
  it('preserves legacy line rings, geometry collections and malformed part errors', () => {
    for (const shape of [{ type: 'LineString' as const, coordinates: geometry.coordinates[0] },
      { type: 'GeometryCollection' as const, geometries: [geometry] }]) {
      expect(load({ height: 4 }, true, shape)).toEqual(load({ height: 4 }, false, shape));
    }
    for (const enabled of [false, true]) expect(() => load({ height: 8, parts: [{ height: 1 }] }, enabled)).toThrow(/geometryIndex/);
  });
});

describe('wall draws in a mixed layer', () => {
  it('coalesces raised neighbors and releases the wall buffer for an all-flat reload', () => {
    vi.stubGlobal('GPUBufferUsage', { VERTEX: 32, COPY_DST: 8 });
    try {
      const buffer = { size: 48, destroy: vi.fn() };
      const device = { createBuffer: vi.fn(() => buffer), queue: { writeBuffer: vi.fn() } };
      const walls = new BuildingWallInstances(device as unknown as GPUDevice);
      const pass = { draw: vi.fn() };
      const ends = new Float32Array(12);
      walls.update(ends, new Float32Array([0, 0, 0, 1, 0, 4, 2, 0, 4, 3, 0, 0, 4, 0, 5, 5, 0, 0]));
      walls.draw(pass as unknown as GPURenderPassEncoder);
      expect(pass.draw.mock.calls).toEqual([[6, 2, 0, 1], [6, 1, 0, 4]]);
      walls.update(ends, new Float32Array(18));
      pass.draw.mockClear();
      walls.draw(pass as unknown as GPURenderPassEncoder);
      expect(pass.draw).not.toHaveBeenCalled();
      expect(buffer.destroy).toHaveBeenCalledOnce();
      expect(device.createBuffer).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
