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
import { crsFromGeoparquetColumn } from '../src/use-cases/load-geoparquet/queries';
import { DEFAULT_WORKSPACE_CRS } from '../src/consts';

/** Camera positions written into every point fixture (see fixtures/geoparquet/make_fixtures.py). */
const LONLAT = [[-73.9945, 40.7286], [-73.9934, 40.7280], [-74.0006, 40.7289]];

const fixture = (name: string) => new Uint8Array(readFileSync(resolve(__dirname, 'fixtures/geoparquet', name)));

let db: AutkDb;
beforeAll(async () => {
  vi.stubGlobal('self', globalThis);
  db = new AutkDb(); await db.init();
}, 120_000);
afterAll(async () => { await (db as any).conn?.close(); for (const engine of engines) await engine.terminate(); vi.unstubAllGlobals(); });

let tableCount = 0;
/** Each test loads into its own workspace, so the first layer's extent does not clip the next. */
async function load(params: Parameters<AutkDb['loadGeoparquet']>[0]) {
  await db.setWorkspace(`gp_${++tableCount}`);
  return db.loadGeoparquet(params);
}

/** Positions of a loaded table, transformed back to longitude and latitude, in frame order. */
async function lonLat(tableName: string, orderBy = 'frame_id') {
  const rows = await db.rawQuery({
    query: `SELECT ST_X(p) AS lon, ST_Y(p) AS lat FROM (
              SELECT ST_Transform(geometry, '${DEFAULT_WORKSPACE_CRS}', 'EPSG:4326', always_xy := true) AS p, ${orderBy} AS k
              FROM ${db.getCurrentWorkspace()}.${tableName}) ORDER BY k`,
    output: { type: 'RETURN_OBJECT' },
  }) as Array<{ lon: number; lat: number }>;
  return rows.map((r) => [r.lon, r.lat]);
}

function expectPositions(actual: number[][], expected = LONLAT) {
  expect(actual).toHaveLength(expected.length);
  actual.forEach(([lon, lat], i) => {
    expect(lon).toBeCloseTo(expected[i][0], 6);
    expect(lat).toBeCloseTo(expected[i][1], 6);
  });
}

describe('loadGeoparquet', () => {
  it('reads a projected CRS from the metadata and transforms to the workspace CRS', async () => {
    const table = await load({ geoparquetBuffer: fixture('points_2263.parquet'), outputTableName: 'frames' });
    expect(table).toMatchObject({ source: 'geoparquet', name: 'frames', type: 'points' });
    expectPositions(await lonLat('frames'));
  });

  it('keeps attribute columns with their Parquet types and stores plain GEOMETRY', async () => {
    const table = await load({ geoparquetBuffer: fixture('points_4326.parquet'), outputTableName: 'frames' });
    expect(table.columns).toEqual([
      { name: 'frame_id', type: 'VARCHAR' },
      { name: 'heading_deg', type: 'DOUBLE' },
      { name: 'captured_at', type: 'TIMESTAMP WITH TIME ZONE' },
      { name: 'camera_slot', type: 'BIGINT' },
      { name: 'geometry', type: 'GEOMETRY' },
    ]);
  });

  it('returns a layer with the attributes as properties', async () => {
    await load({ geoparquetBuffer: fixture('points_4326.parquet'), outputTableName: 'frames' });
    const layer = await db.getLayer('frames');
    expect(layer.features).toHaveLength(3);
    const first = layer.features.find((f) => f.properties?.frame_id === 'a:2');
    expect(first?.geometry?.type).toBe('Point');
    expect(first?.properties).toMatchObject({ frame_id: 'a:2', heading_deg: 95.5, camera_slot: 4 });
  });

  it('treats an omitted CRS as longitude and latitude, as the specification says', async () => {
    await load({ geoparquetBuffer: fixture('points_nocrs.parquet'), outputTableName: 'frames' });
    expectPositions(await lonLat('frames'));
  });

  it('refuses a CRS stated as unknown unless sourceCrs is given', async () => {
    await expect(load({ geoparquetBuffer: fixture('points_nullcrs.parquet'), outputTableName: 'frames' }))
      .rejects.toThrow(/unknown; pass sourceCrs/);
    await load({ geoparquetBuffer: fixture('points_nullcrs.parquet'), outputTableName: 'frames', sourceCrs: 'EPSG:4326' });
    expectPositions(await lonLat('frames'));
  });

  it('uses the primary geometry column whatever its name, and stores it as geometry', async () => {
    const table = await load({ geoparquetBuffer: fixture('points_loc.parquet'), outputTableName: 'frames' });
    expect(table.columns.map((c) => c.name)).toEqual(['frame_id', 'heading_deg', 'captured_at', 'camera_slot', 'geometry']);
    expectPositions(await lonLat('frames'));
  });

  it('drops the bounding-box covering column', async () => {
    const table = await load({ geoparquetBuffer: fixture('points_bbox.parquet'), outputTableName: 'frames' });
    expect(table.columns.map((c) => c.name)).not.toContain('bbox');
  });

  it('keeps only the requested columns, and rejects unknown or geometry ones', async () => {
    const table = await load({ geoparquetBuffer: fixture('points_4326.parquet'), outputTableName: 'frames', columns: ['heading_deg', 'frame_id'] });
    expect(table.columns.map((c) => c.name)).toEqual(['heading_deg', 'frame_id', 'geometry']);
    await expect(load({ geoparquetBuffer: fixture('points_4326.parquet'), outputTableName: 'frames', columns: ['nope'] }))
      .rejects.toThrow(/Column 'nope' not found/);
    await expect(load({ geoparquetBuffer: fixture('points_bbox.parquet'), outputTableName: 'frames', columns: ['bbox'] }))
      .rejects.toThrow(/geometry or covering column/);
  });

  it('infers polylines, and rejects mixed geometry families', async () => {
    expect((await load({ geoparquetBuffer: fixture('line.parquet'), outputTableName: 'street' })).type).toBe('polylines');
    await expect(load({ geoparquetBuffer: fixture('mixed.parquet'), outputTableName: 'mixed' }))
      .rejects.toThrow(/mixes geometry families/);
  });

  it('loads a plain Parquet file as a table, or with geometry from coordinate or WKB columns', async () => {
    const plainTable = await load({ geoparquetBuffer: fixture('plain.parquet'), outputTableName: 'plain' });
    expect(plainTable.type).toBeUndefined();
    expect(plainTable.columns.map((c) => c.name)).toContain('wkb');

    const fromCoordinates = await load({
      geoparquetBuffer: fixture('plain.parquet'), outputTableName: 'frames',
      geometryColumns: { latColumnName: 'lat', longColumnName: 'lon' },
    });
    expect(fromCoordinates.type).toBe('points');
    expectPositions(await lonLat('frames'));

    const fromWkb = await load({ geoparquetBuffer: fixture('plain.parquet'), outputTableName: 'frames', geometryColumn: 'wkb' });
    expect(fromWkb.type).toBe('points');
    expect(fromWkb.columns.map((c) => c.name)).not.toContain('wkb');
    expectPositions(await lonLat('frames'));
  });

  it('leaves the caller\'s buffer usable', async () => {
    const bytes = fixture('points_4326.parquet');
    const length = bytes.byteLength;
    await load({ geoparquetBuffer: bytes, outputTableName: 'frames' });
    expect(bytes.byteLength).toBe(length);
    await load({ geoparquetBuffer: bytes, outputTableName: 'frames_again' });
  });

  it('fetches a file from a URL', async () => {
    const bytes = fixture('points_4326.parquet');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(bytes)));
    try {
      const table = await load({ geoparquetFileUrl: 'https://example.org/frames.parquet', outputTableName: 'frames' });
      expect(table.type).toBe('points');
    } finally {
      vi.unstubAllGlobals();
      vi.stubGlobal('self', globalThis);
    }
  });

  it('reads a file held in a data: URL, as pyautark sends a GeoDataFrame', async () => {
    const base64 = Buffer.from(fixture('points_2263.parquet')).toString('base64');
    const table = await load({ geoparquetFileUrl: `data:application/vnd.apache.parquet;base64,${base64}`, outputTableName: 'frames' });
    expect(table.type).toBe('points');
    expectPositions(await lonLat('frames'));
  });

  it('rejects ambiguous or missing sources and leaves no table behind on failure', async () => {
    await expect(load({ outputTableName: 'x' })).rejects.toThrow(/must be provided/);
    await expect(load({ geoparquetFileUrl: 'a', geoparquetBuffer: fixture('line.parquet'), outputTableName: 'x' }))
      .rejects.toThrow(/Cannot provide both/);
    await expect(load({ geoparquetBuffer: fixture('mixed.parquet'), outputTableName: 'broken' })).rejects.toThrow();
    expect(db.getTablesMetadata().map((t) => t.name)).not.toContain('broken');
    const leftovers = await db.rawQuery({
      query: `SELECT table_name FROM information_schema.tables WHERE table_name = 'broken'`,
      output: { type: 'RETURN_OBJECT' },
    }) as unknown[];
    expect(leftovers).toHaveLength(0);
  });

  it('restores GeoParquet conversion for other queries', async () => {
    await load({ geoparquetBuffer: fixture('points_4326.parquet'), outputTableName: 'frames' });
    const rows = await db.rawQuery({
      query: `SELECT current_setting('enable_geoparquet_conversion') AS on_`,
      output: { type: 'RETURN_OBJECT' },
    }) as Array<{ on_: unknown }>;
    expect(rows[0].on_).toBe(true);
  });
});

describe('crsFromGeoparquetColumn', () => {
  it('follows the GeoParquet rules for omitted, null and identified CRSs', () => {
    expect(crsFromGeoparquetColumn({ encoding: 'WKB' })).toBe('EPSG:4326');
    expect(crsFromGeoparquetColumn({ encoding: 'WKB', crs: null })).toBeNull();
    expect(crsFromGeoparquetColumn({ crs: { id: { authority: 'EPSG', code: 2263 } } })).toBe('EPSG:2263');
    expect(crsFromGeoparquetColumn({ crs: { id: { authority: 'OGC', code: 'CRS84' } } })).toBe('EPSG:4326');
    expect(crsFromGeoparquetColumn({ crs: { name: 'no identifier' } })).toBeUndefined();
    expect(crsFromGeoparquetColumn({ crs: 'EPSG:2260' })).toBe('EPSG:2260');
  });
});
