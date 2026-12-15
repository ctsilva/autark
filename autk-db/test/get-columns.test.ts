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

describe('getColumns', () => {
  it('reads the columns of a layer in the row order of getLayer, without its geometry', async () => {
    const read = await db.getColumns('frames', { columns: ['frame_id', 'heading_deg'] });
    const properties = (await db.getLayer('frames')).features.map((f) => f.properties!);
    expect(read.count).toBe(3);
    expect(Object.keys(read.columns)).toEqual(['frame_id', 'heading_deg']);
    expect(read.columns.frame_id).toEqual(properties.map((p) => p.frame_id));
    expect(Array.from(read.columns.heading_deg as Float64Array)).toEqual(properties.map((p) => p.heading_deg ?? NaN));
  });

  it('reads a table that is not a points layer, and one without a geometry', async () => {
    const street = await db.getColumns('street', { columns: [] });
    expect(street.count).toBe((await db.getLayer('street')).features.length);
    expect(street.columns).toEqual({});
    await db.rawQuery({
      query: `SELECT * FROM (VALUES (1, 'a'), (NULL, NULL)) t(n, s)`,
      output: { type: 'CREATE_TABLE', tableName: 'plain' },
    });
    const plain = await db.getColumns('plain', { columns: ['n', 's'] });
    expect(plain.count).toBe(2);
    const a = (plain.columns.s as Array<string | null>).indexOf('a');
    expect((plain.columns.n as Float64Array)[a]).toBe(1);
    expect(Number.isNaN((plain.columns.n as Float64Array)[1 - a])).toBe(true);
    expect(plain.columns.s[1 - a]).toBeNull();
  });

  it('refuses a missing column and the geometry column', async () => {
    await expect(db.getColumns('frames', { columns: ['nope'] })).rejects.toThrow(/not found/);
    await expect(db.getColumns('frames', { columns: ['geometry'] })).rejects.toThrow(/geometry column/);
    await expect(db.getColumns('missing', { columns: [] })).rejects.toThrow(/not found/);
  });
});
