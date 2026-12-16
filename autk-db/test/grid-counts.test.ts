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
let points: Array<[number, number]>;
let rows: Array<Record<string, any>>;
beforeAll(async () => {
  vi.stubGlobal('self', globalThis);
  db = new AutkDb(); await db.init();
  await db.loadGeoparquet({ geoparquetBuffer: fixture('points_2263.parquet'), outputTableName: 'frames' });
  const read = await db.getPointColumns('frames', {});
  points = [];
  for (let at = 0; at < read.positions.length; at += 2) points.push([read.positions[at], read.positions[at + 1]]);
  rows = (await db.getLayer('frames')).features.map((f) => f.properties!);
}, 120_000);
afterAll(async () => { await (db as any).conn?.close(); for (const engine of engines) await engine.terminate(); vi.unstubAllGlobals(); });

/** The counts per cell of `points`, keyed `ix,iy`, as gridCounts should give them. */
function countsOf(points: Array<[number, number]>, size: number): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [x, y] of points) {
    if (!Number.isFinite(x)) continue;
    const key = `${Math.floor(x / size)},${Math.floor(y / size)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function asMap(grid: { cells: number; ix: Float64Array; iy: Float64Array; counts: Float64Array }): Map<string, number> {
  const counts = new Map<string, number>();
  for (let cell = 0; cell < grid.cells; cell++) counts.set(`${grid.ix[cell]},${grid.iy[cell]}`, grid.counts[cell]);
  return counts;
}

describe('gridCounts', () => {
  it('counts the points per cell, aligned on the CRS origin', async () => {
    for (const size of [50, 500, 5000]) {
      const grid = await db.gridCounts('frames', { cellSize: size });
      expect(grid.cellSize).toBe(size);
      expect(asMap(grid)).toEqual(countsOf(points, size));
      expect(grid.total).toBe(points.filter(([x]) => Number.isFinite(x)).length);
    }
  });

  it('counts only the rows that pass the filters', async () => {
    const id = rows[0].frame_id;
    const grid = await db.gridCounts('frames', { cellSize: 500, filters: [{ column: 'frame_id', oneOf: [id] }] });
    expect(grid.total).toBe(rows.filter((row) => row.frame_id === id).length);
    expect((await db.gridCounts('frames', { cellSize: 500, filters: [{ column: 'frame_id', oneOf: [] }] })).cells).toBe(0);
  });

  it('refuses a cell size that is not a positive number, and a missing table', async () => {
    for (const cellSize of [0, -1, Number.NaN, Infinity]) await expect(db.gridCounts('frames', { cellSize })).rejects.toThrow(/positive number/);
    await expect(db.gridCounts('none', { cellSize: 1 })).rejects.toThrow(/not found/);
  });
});
