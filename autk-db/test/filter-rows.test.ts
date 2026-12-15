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
let rows: Array<Record<string, any>>;
beforeAll(async () => {
  vi.stubGlobal('self', globalThis);
  db = new AutkDb(); await db.init();
  await db.loadGeoparquet({ geoparquetBuffer: fixture('points_2263.parquet'), outputTableName: 'frames' });
  rows = (await db.getLayer('frames')).features.map((f) => f.properties!);
}, 120_000);
afterAll(async () => { await (db as any).conn?.close(); for (const engine of engines) await engine.terminate(); vi.unstubAllGlobals(); });

/** The flags filterRows should give, from the rows getLayer exports in the same order. */
const expected = (pass: (row: Record<string, any>) => boolean) => rows.map((row) => (pass(row) ? 1 : 0));

describe('filterRows', () => {
  it('passes every row without a filter', async () => {
    const { count, keep } = await db.filterRows('frames', []);
    expect(count).toBe(rows.length);
    expect(Array.from(keep)).toEqual(rows.map(() => 1));
  });

  it('keeps the rows in a range of numbers, inclusive, in the row order of getLayer, and fails a missing value', async () => {
    const headings = rows.map((row) => row.heading_deg).filter((h) => typeof h === 'number').sort((a, b) => a - b);
    const min = headings[0], max = headings[headings.length - 1] - 0.001;
    const { keep } = await db.filterRows('frames', [{ column: 'heading_deg', min, max }]);
    expect(Array.from(keep)).toEqual(expected((row) => typeof row.heading_deg === 'number' && row.heading_deg >= min && row.heading_deg <= max));
  });

  it('keeps the rows with one of a set of values', async () => {
    const id = rows[0].frame_id;
    const { keep } = await db.filterRows('frames', [{ column: 'frame_id', oneOf: [id, 'none'] }]);
    expect(Array.from(keep)).toEqual(expected((row) => row.frame_id === id));
    expect(Array.from((await db.filterRows('frames', [{ column: 'frame_id', oneOf: [] }])).keep)).toEqual(rows.map(() => 0));
  });

  it('reads text as the column type, so a time window takes ISO 8601 text', async () => {
    // getLayer writes a time as DuckDB does, such as '2016-06-28 14:00:46+00'; a row without one fails.
    const times = rows.map((row) => (row.captured_at ? Date.parse(row.captured_at.replace(' ', 'T').replace(/\+00$/, 'Z')) : NaN));
    const cut = new Date(Math.min(...times.filter(Number.isFinite))).toISOString();
    const { keep } = await db.filterRows('frames', [{ column: 'captured_at', max: cut }]);
    expect(Array.from(keep)).toEqual(times.map((t) => (t <= Date.parse(cut) ? 1 : 0)));
    expect(keep.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
  });

  it('needs every filter to pass', async () => {
    const id = rows[0].frame_id;
    const { keep } = await db.filterRows('frames', [{ column: 'frame_id', oneOf: [id] }, { column: 'camera_slot', oneOf: [-1] }]);
    expect(Array.from(keep)).toEqual(rows.map(() => 0));
  });

  it('refuses a missing column, the geometry and a value that is neither a number nor text', async () => {
    await expect(db.filterRows('frames', [{ column: 'nope', min: 1 }])).rejects.toThrow(/not found/);
    await expect(db.filterRows('frames', [{ column: 'geometry', min: 1 }])).rejects.toThrow(/geometry column/);
    await expect(db.filterRows('frames', [{ column: 'heading_deg', min: NaN }])).rejects.toThrow(/not a finite number/);
    await expect(db.filterRows('frames', [{ column: 'heading_deg', min: {} as any }])).rejects.toThrow(/neither a number nor text/);
  });

  it('keeps a value with a quote as text, not SQL', async () => {
    const { keep } = await db.filterRows('frames', [{ column: 'frame_id', oneOf: ["x' OR '1'='1"] }]);
    expect(Array.from(keep)).toEqual(rows.map(() => 0));
  });
});
