import type { FeatureCollection, Geometry, Polygon } from 'geojson';
import { describe, expect, it, vi } from 'vitest';
import { TriangulatorBuildings } from '../src/triangulator-buildings';

const square = (x: number): Polygon => ({
  type: 'Polygon',
  coordinates: [[[x, 0], [x + 2, 0], [x + 2, 2], [x, 2], [x, 0]]],
});

function buildings(geometries: Geometry[], properties: Record<string, unknown> = {}): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', id: 'building-a', geometry: { type: 'GeometryCollection', geometries }, properties }],
  };
}

describe('building parts share one feature identity', () => {
  it.each([1, 2, 5])('triangulates %i original parts with inherited attributes', (count) => {
    const input = buildings(Array.from({ length: count }, (_, i) => square(i * 3)), { height: 12 });
    const before = structuredClone(input);
    const [meshes, components] = TriangulatorBuildings.buildMesh(input, [0, 0]);
    expect(meshes.length).toBeGreaterThanOrEqual(count);
    expect(new Set(meshes.map(m => m.featureIndex))).toEqual(new Set([0]));
    expect(components).toHaveLength(1);
    expect(components[0].featureId).toBe('building-a');
    expect(components[0].nPoints).toBe(meshes.reduce((n, m) => n + m.position.length / 3, 0));
    expect(components[0].nTriangles).toBe(meshes.reduce((n, m) => n + m.indices.length / 3, 0));
    expect(input).toEqual(before);
  });

  it('uses geometryIndex rather than the order of part metadata', () => {
    const [meshes] = TriangulatorBuildings.buildMesh(buildings([square(0), square(3)], {
      height: 50,
      parts: [{ geometryIndex: 1, height: 25, min_height: 5 }, { geometryIndex: 0, height: 12 }],
    }), [0, 0]);
    const heights = [[], []] as number[][];
    for (const mesh of meshes) {
      for (let i = 0; i < mesh.position.length; i += 3) {
        heights[mesh.position[i] < 3 ? 0 : 1].push(mesh.position[i + 2]);
      }
    }
    expect(Math.max(...heights[0])).toBe(12);
    expect(Math.min(...heights[0])).toBe(0);
    expect(Math.max(...heights[1])).toBe(25);
    expect(Math.min(...heights[1])).toBe(5);
  });

  it('rejects building parts without explicit indices', () => {
    expect(() => TriangulatorBuildings.buildMesh(buildings([square(0)], { parts: [{ height: 10 }] }), [0, 0]))
      .toThrow(/geometryIndex/);
  });

  it('allows part levels to override a building height, without treating zero as missing', () => {
    const [meshes] = TriangulatorBuildings.buildMesh(buildings([square(0), square(3)], {
      height: 50,
      parts: [{ geometryIndex: 0, 'building:levels': 2 }, { geometryIndex: 1, height: 0 }],
    }), [0, 0]);
    expect(Math.max(...meshes[0].position.filter((_, i) => i % 3 === 2))).toBeCloseTo(6.8);
    expect(meshes.at(-1)?.indices).toHaveLength(6);
    expect(meshes.at(-1)?.position.filter((_, i) => i % 3 === 2)).toEqual(new Float32Array(4));
  });

  it('gives only untagged parts the opt-in synthetic height', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const [missing] = TriangulatorBuildings.buildMesh(buildings([square(0)]), [0, 0], true);
      expect(Math.max(...missing[0].position)).toBe(17);
      for (const height of [null, 0]) {
        const [meshes] = TriangulatorBuildings.buildMesh(buildings([square(0)], { height }), [0, 0], true);
        expect(meshes).toHaveLength(1);
        expect(meshes[0].indices).toHaveLength(6);
        expect(meshes[0].position.filter((_, i) => i % 3 === 2)).toEqual(new Float32Array(4));
      }
      expect(random).toHaveBeenCalledOnce();
    } finally {
      random.mockRestore();
    }
  });

  it('preserves IDs, source heights and every polygon of a footprint-only MultiPolygon', () => {
    const input: FeatureCollection = { type: 'FeatureCollection', features: [
      { type: 'Feature', id: 'unknown', properties: null, geometry: square(0) },
      { type: 'Feature', id: 'zero', properties: { height: '0', 'roof:shape': 'gabled' },
        geometry: { type: 'MultiPolygon', coordinates: [square(3).coordinates, square(6).coordinates] } },
      { type: 'Feature', id: 'levels', properties: { height: null, levels: 2 }, geometry: square(9) },
    ] };
    const before = structuredClone(input);
    const [meshes, components] = TriangulatorBuildings.buildMesh(input, [0, 0]);
    expect(components.map(c => [c.featureId, c.nTriangles])).toEqual([['unknown', 2], ['zero', 4], ['levels', 10]]);
    expect(meshes.map(m => m.featureIndex)).toEqual([0, 1, 1, 2, 2]);
    expect(input).toEqual(before);
  });

  it('keeps invalid ranges, degenerate footprints and heightless lines out of the mesh', () => {
    const cases = [{height: -2}, {height: 'bad'}, {height: Infinity}, {height: 2, min_height: 2},
      {height: null, min_height: 2}, {height: 0, min_height: 'bad'}];
    const input: FeatureCollection = {type: 'FeatureCollection', features: [
      ...cases.map(properties => ({type: 'Feature' as const, properties, geometry: square(0)})),
      {type: 'Feature', properties: {}, geometry: {type: 'LineString', coordinates: [[0, 0], [2, 0], [0, 0]]}},
      {type: 'Feature', properties: {}, geometry: {type: 'Polygon', coordinates: []}},
    ]};
    const [meshes, components] = TriangulatorBuildings.buildMesh(input, [0, 0]);
    expect(meshes).toEqual([]);
    expect(components.every(c => c.nTriangles === 0)).toBe(true);
  });

  it.each([
    [{ geometryIndex: 2, height: 10 }],
    [{ geometryIndex: -1, height: 10 }],
    [{ geometryIndex: 0.5, height: 10 }],
    [{ geometryIndex: 0, height: 10 }, { geometryIndex: 0, height: 20 }],
    [{ geometryIndex: 0, height: 10 }, { height: 20 }],
  ].map(parts => ({ parts })))('rejects ambiguous or invalid part indices: %j', ({ parts }) => {
    expect(() => TriangulatorBuildings.buildMesh(buildings([square(0), square(3)], { parts }), [0, 0])).toThrow(/geometryIndex/);
  });

  it('rejects nested building collections instead of silently skipping them', () => {
    expect(() => TriangulatorBuildings.buildMesh(buildings([{ type: 'GeometryCollection', geometries: [square(0)] }], {
      height: 10,
    }), [0, 0])).toThrow(/nested/i);
  });

  it.each([10, 0, null])('preserves courtyard area at height %s', (height) => {
    const polygon: Polygon = {
      type: 'Polygon',
      coordinates: [
        [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]],
        [[3, 3], [3, 7], [7, 7], [7, 3], [3, 3]],
      ],
    };
    const [meshes] = TriangulatorBuildings.buildMesh(buildings([polygon], { height }), [0, 0]);
    let roofArea = 0;
    for (const mesh of meshes) {
      for (let i = 0; i < mesh.indices.length; i += 3) {
        const [a, b, c] = Array.from(mesh.indices.slice(i, i + 3)).map(index => Array.from(mesh.position.slice(index * 3, index * 3 + 3)));
        if (![a, b, c].every(p => p[2] === (height ?? 0))) continue;
        roofArea += Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2;
      }
    }
    expect(roofArea).toBeCloseTo(84);
  });
});

describe('instanced wall geometry', () => {
  it('retains component offsets across an empty polygon and a flat surface', () => {
    const input: FeatureCollection = { type: 'FeatureCollection', features: [
      { type: 'Feature', id: 'one', properties: {height: 8}, geometry: square(0) },
      { type: 'Feature', id: 'empty', properties: {height: null}, geometry: {type: 'Polygon', coordinates: []} },
      { type: 'Feature', id: 'flat', properties: {height: null}, geometry: square(3) },
      { type: 'Feature', id: 'four', properties: {height: 8}, geometry: square(6) },
    ]};
    const mixed = TriangulatorBuildings.tryBuildInstancedWalls(input, [0, 0])!;
    expect(mixed.geometry.map(g => g.featureIndex)).toEqual([0, 2, 3]);
    expect(mixed.components.map(c => c.nPoints)).toEqual([4, 0, 4, 4]);
    expect(mixed.wallEnds.length).toBe(24);
    expect(mixed.wallEnds.slice(8, 16)).toEqual(new Float32Array(8));
  });

  it.each([false, true])('preserves roofs and directed exterior and courtyard edges, reversed=%s', reverse => {
    const outer = [[10,10],[16,10],[18,10],[18,18],[15,15],[10,18],[10,10]];
    const hole = [[11,11],[13,11],[13,13],[11,13]]; // Open ring, same winding as exterior.
    const rings = [outer, hole].map(ring => reverse ? [...ring].reverse() : ring);
    const input: FeatureCollection = { type: 'FeatureCollection', features: [
      { type: 'Feature', id: 17, properties: { levels: 2 }, geometry: { type: 'Polygon', coordinates: rings } },
      { type: 'Feature', id: 'two', properties: { 'building:height': '8 m' },
        geometry: { type: 'MultiPolygon', coordinates: [square(22).coordinates, square(32).coordinates] } },
    ] };
    const origin = [11, 12];
    const [meshes, components] = TriangulatorBuildings.buildMesh(input, origin);
    const compact = TriangulatorBuildings.tryBuildInstancedWalls(input, origin)!;
    expect(compact.components.map(c => [c.featureIndex, c.featureId])).toEqual(components.map(c => [c.featureIndex, c.featureId]));
    expect(compact.geometry).toHaveLength(3);
    let edge = 0;
    for (const [i, roof] of compact.geometry.entries()) {
      const walls = meshes[i * 2].position;
      expect(roof).toEqual(meshes[i * 2 + 1]);
      const actual: number[][] = [], expected: number[][] = [];
      for (let j = 0; j < roof.position.length; j += 3) {
        actual.push([roof.position[j], roof.position[j + 1], compact.wallEnds[edge++], compact.wallEnds[edge++], roof.position[j + 2]]);
      }
      for (let j = 0; j < walls.length; j += 12) expected.push([walls[j], walls[j + 1], walls[j + 3], walls[j + 4], walls[j + 8]]);
      expect(actual.sort()).toEqual(expected.sort());
    }
    expect(edge).toBe(compact.wallEnds.length);
  });
});
