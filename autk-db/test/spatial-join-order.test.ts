import type { AsyncDuckDB } from '@duckdb/duckdb-wasm';
import type { FeatureCollection, Polygon } from 'geojson';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const engines = vi.hoisted(() => [] as AsyncDuckDB[]);
vi.mock('../src/duckdb', () => ({ loadDb: async () => {
  const { loadDb } = await import('../src/duckdb-node');
  const engine = await loadDb(); engines.push(engine); return engine;
} }));
import { AutkDb } from '../src/db';

// A selection made on one export of a layer is an array index. It stays meaningful
// across enrichments only if each spatial join keeps the root's feature order and count.
let db: AutkDb;
beforeAll(async () => {
  vi.stubGlobal('self', globalThis);
  db = new AutkDb(); await db.init();
}, 120_000);
afterAll(async () => { await (db as any).conn?.close(); for (const engine of engines) await engine.terminate(); vi.unstubAllGlobals(); });

/** A grid of unit squares; cell i holds i % 4 points, so some cells have none. */
const CELLS = 300;
const square = (i: number): Polygon => {
  const x = (i % 20) * 2, y = Math.floor(i / 20) * 2;
  return { type: 'Polygon', coordinates: [[[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1], [x, y]]] };
};
const root: FeatureCollection = {
  type: 'FeatureCollection',
  features: Array.from({ length: CELLS }, (_, i) => ({ type: 'Feature', geometry: square(i), properties: { name: `cell-${i}` } })),
};
const expected = (i: number) => i % 4;
const points = [['name', 'value', 'Latitude', 'Longitude']];
for (let i = 0; i < CELLS; i++) {
  const x = (i % 20) * 2, y = Math.floor(i / 20) * 2;
  for (let k = 0; k < expected(i); k++) points.push([`p-${i}-${k}`, String(i), String(y + 0.2 + 0.2 * k), String(x + 0.5)]);
}

describe('spatial joins keep the root feature order of a non-OSM layer', () => {
  it('keeps index, source key, and zero counts across two successive joins', async () => {
    await db.setWorkspace('join_order', { crs: 'EPSG:4326', precisionGrid: 1e-10 });
    await db.loadGeojson({ outputTableName: 'cells', geojsonObject: root });
    await db.loadCsv({ outputTableName: 'samples', csvObject: points, geometryColumns: true });

    const before = await db.getLayer('cells');
    const selection = [5, 8]; // cell-5 has one point; cell-8 has none.
    expect(selection.map(i => before.features[i].properties?.name)).toEqual(['cell-5', 'cell-8']);

    await db.spatialQuery({ tableRootName: 'cells', tableJoinName: 'samples', groupBy: [{ column: '*', aggregateFn: 'count' }] });
    const first = await db.getLayer('cells');
    expect(first.features).toHaveLength(CELLS);
    expect(first.features[8].properties?.sjoin.count.samples).toBe(0);

    await db.spatialQuery({ tableRootName: 'cells', tableJoinName: 'samples', groupBy: [{ column: 'value', aggregateFn: 'sum' }] });
    const second = await db.getLayer('cells');
    expect(second.features).toHaveLength(CELLS);

    for (const i of selection) expect(second.features[i].properties?.name).toBe(`cell-${i}`);
    expect(second.features.map(f => f.properties?.name)).toEqual(root.features.map(f => f.properties?.name));
    // json_merge_patch keeps the first join's count beside the second join's sum.
    expect(second.features[5].properties?.sjoin).toEqual({ count: { samples: 1 }, sum: { 'samples.value': 5 } });
    // A root feature with no match is kept: COUNT is 0; SUM is SQL NULL, which
    // json_merge_patch drops, so the key is absent rather than null.
    expect(second.features[8].properties?.sjoin).toEqual({ count: { samples: 0 }, sum: {} });

    // The normalized path wraps the join in a window over the ordered result.
    await db.spatialQuery({ tableRootName: 'cells', tableJoinName: 'samples', groupBy: [{ column: '*', aggregateFn: 'count', normalize: true }] });
    const third = await db.getLayer('cells');
    expect(third.features.map(f => f.properties?.name)).toEqual(root.features.map(f => f.properties?.name));
    expect(third.features.map(f => f.properties?.sjoin.count.samples)).toEqual(root.features.map((_, i) => expected(i)));
  }, 120_000);
});
