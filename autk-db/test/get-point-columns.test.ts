import type { AsyncDuckDB } from '@duckdb/duckdb-wasm';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const engines = vi.hoisted(() => [] as AsyncDuckDB[]);
vi.mock('../src/duckdb', () => ({ loadDb: async () => {
  const { loadDb } = await import('../src/duckdb-node');
  const engine = await loadDb(); engines.push(engine); return engine;
} }));
import { AutkDb } from '../src/db';

const fixture = (name: string) => new Uint8Array(readFileSync(resolve(__dirname, 'fixtures/geoparquet', name)));

let db: AutkDb;
beforeAll(async () => {
  vi.stubGlobal('self', globalThis);
  db = new AutkDb(); await db.init();
  await db.loadGeoparquet({ geoparquetBuffer: fixture('points_2263.parquet'), outputTableName: 'frames' });
  await db.loadGeoparquet({ geoparquetBuffer: fixture('line.parquet'), outputTableName: 'street' });
}, 120_000);
afterAll(async () => { await (db as any).conn?.close(); for (const engine of engines) await engine.terminate(); vi.unstubAllGlobals(); });

describe('getPointColumns', () => {
  it('gives the positions getLayer gives, in its row order, with their bounding box', async () => {
    const columns = await db.getPointColumns('frames');
    const layer = await db.getLayer('frames');
    expect(columns.count).toBe(3);
    expect(columns.positions).toBeInstanceOf(Float64Array);
    layer.features.forEach((feature, i) => {
      const [x, y] = (feature.geometry as { coordinates: number[] }).coordinates;
      expect(columns.positions[2 * i]).toBeCloseTo(x, 6);
      expect(columns.positions[2 * i + 1]).toBeCloseTo(y, 6);
    });
    const xs = [0, 2, 4].map((i) => columns.positions[i]);
    const ys = [1, 3, 5].map((i) => columns.positions[i]);
    expect(columns.bbox).toEqual([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
    expect(columns.columns).toEqual({});
  });

  it('reads numbers and timestamps as doubles and other columns as text, in the row order of getLayer', async () => {
    const { columns } = await db.getPointColumns('frames', { columns: ['heading_deg', 'camera_slot', 'captured_at', 'frame_id'] });
    const layer = await db.getLayer('frames');
    const properties = layer.features.map((f) => f.properties!);
    expect(columns.heading_deg).toBeInstanceOf(Float64Array);
    expect(Array.from(columns.heading_deg as Float64Array)).toEqual(properties.map((p) => p.heading_deg ?? NaN));
    expect(Array.from(columns.camera_slot as Float64Array)).toEqual(properties.map((p) => Number(p.camera_slot)));
    expect(columns.frame_id).toEqual(properties.map((p) => p.frame_id));
    (columns.captured_at as Float64Array).forEach((ms, i) => expect(ms).toBe(Date.parse(properties[i].captured_at)));
  });

  it('gives NaN for a missing number, null for missing text, and NaN positions for a row without a point', async () => {
    await db.rawQuery({
      query: `SELECT * FROM (VALUES (ST_Point(1, 2), 5.0, 'a'), (NULL, NULL, NULL)) t(geometry, v, s)`,
      output: { type: 'CREATE_TABLE', tableName: 'gaps', tableType: 'points' },
    });
    const gaps = await db.getPointColumns('gaps', { columns: ['v', 's'] });
    // DuckDB may store the VALUES rows in either order; row i of every array is the same row.
    const a = gaps.columns.s.indexOf('a' as never), empty = 1 - a;
    expect([gaps.positions[2 * a], gaps.positions[2 * a + 1]]).toEqual([1, 2]);
    expect([gaps.positions[2 * empty], gaps.positions[2 * empty + 1]]).toEqual([NaN, NaN]);
    expect((gaps.columns.v as Float64Array)[a]).toBe(5);
    expect((gaps.columns.v as Float64Array)[empty]).toBeNaN();
    expect(gaps.columns.s[empty]).toBeNull();
    expect(gaps.bbox).toEqual([1, 2, 1, 2]);
  });

  it('refuses a layer that is not points, a missing column and the geometry column', async () => {
    await expect(db.getPointColumns('street')).rejects.toThrow(/points layers only/);
    await expect(db.getPointColumns('frames', { columns: ['nope'] })).rejects.toThrow(/Column 'nope' not found/);
    await expect(db.getPointColumns('frames', { columns: ['geometry'] })).rejects.toThrow(/geometry column/);
    await expect(db.getPointColumns('missing')).rejects.toThrow(/not found/);
  });
});
