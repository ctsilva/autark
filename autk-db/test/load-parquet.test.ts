import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.mock('../src/duckdb', () => import('../src/duckdb-node'));
import { AutkDb } from '../src/db';
import { quoteSqlLiteral } from '../src/utils';

// ogr2ogr -f Parquet -t_srs EPSG:3857 -lco GEOMETRY_ENCODING=WKB regions-3857.parquet regions.geojson
const region = readFileSync(new URL('./fixtures/regions-3857.parquet', import.meta.url));
const db = new AutkDb();
let connection: AsyncDuckDBConnection;

beforeAll(async () => {
    await db.init();
    connection = (db as unknown as { conn: AsyncDuckDBConnection }).conn;
}, 120_000);

afterAll(() => db.destroy());

async function parquet(filename: string, sql: string, geo?: object): Promise<Uint8Array> {
    const directory = await mkdtemp(join(tmpdir(), 'autk-parquet-test-'));
    const path = join(directory, filename);
    try {
        const metadata = geo ? `, KV_METADATA {geo: ${quoteSqlLiteral(JSON.stringify(geo))}}` : '';
        await connection.query(`COPY (${sql}) TO ${quoteSqlLiteral(path)} (FORMAT PARQUET${metadata})`);
        return await readFile(path);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

it('loads plain columns from a Parquet buffer and preserves a prior table when an overwrite fails', async () => {
    const rows = await parquet('parquet-tests-table.parquet', `SELECT 3 AS value, 'note' AS "properties"`);
    const name = 'tabular "test"';
    const table = await db.loadParquet({ outputTableName: name, parquetBuffer: rows });
    expect(table.type).toBeUndefined();
    expect(table.columns).toEqual([{ name: 'value', type: 'INTEGER' }, { name: 'properties', type: 'VARCHAR' }]);

    await expect(db.loadParquet({ outputTableName: name, parquetBuffer: region, geometryColumn: 'missing' })).rejects.toThrow(/geometry column.*missing/);
    expect(db.getTablesMetadata().find(({ name: id }) => id === name)).toEqual(table);
    const result = await connection.query(`SELECT value, properties FROM autk."tabular ""test"""`);
    expect(result.toArray()[0].value).toBe(3);
    expect(result.toArray()[0].properties).toBe('note');
});

it('infers the primary geometry and CRS of a projected GeoParquet file and returns it through getLayer', async () => {
    await db.setWorkspace('geoparquet', { crs: 'EPSG:4326', precisionGrid: 1e-7 });
    const table = await db.loadParquet({ outputTableName: 'regions', parquetBuffer: region });
    expect(table.type).toBe('polygons');
    expect(table.columns).toContainEqual({ name: 'geometry', type: 'GEOMETRY' });
    expect(table.boundingBox?.minLon).toBeCloseTo(0.9, 5);
    expect(table.boundingBox?.minLat).toBeCloseTo(1.9, 5);
    const collection = await db.getLayer('regions');
    expect(collection.features[0].geometry.type).toBe('Polygon');
    expect(collection.features[0].properties).toMatchObject({ name: 'Review Region' });
});

it('loads GeoParquet from a URL through the same spatial import path', async () => {
    await db.setWorkspace('parquet_url', { crs: 'EPSG:4326', precisionGrid: 1e-7 });
    await db.loadParquet({
        outputTableName: 'url_regions',
        parquetFileUrl: `data:application/octet-stream;base64,${region.toString('base64')}`,
    });
    expect((await db.getLayer('url_regions')).features[0].properties).toMatchObject({ name: 'Review Region' });
});

it('ignores malformed GeoParquet metadata for tabular and explicitly described spatial imports', async () => {
    const blob = await parquet('parquet-invalid-geo.parquet', `SELECT ST_AsWKB(ST_Point(1, 2)) AS wkb`, {});
    await db.setWorkspace('parquet_invalid_geo', { crs: 'EPSG:4326', precisionGrid: 1e-7 });
    const table = await db.loadParquet({ outputTableName: 'plain', parquetBuffer: blob });
    expect(table.type).toBeUndefined();
    await expect(db.loadParquet({ outputTableName: 'points', parquetBuffer: blob, geometryColumn: 'wkb' }))
        .rejects.toThrow(/Set sourceCrs/);
    await db.loadParquet({ outputTableName: 'points', parquetBuffer: blob, geometryColumn: 'wkb', sourceCrs: 'EPSG:4326' });
    expect((await db.getLayer('points')).features[0].geometry).toEqual({ type: 'Point', coordinates: [1, 2] });
});

it('supports an explicitly named WKB column and keeps a text properties column as a feature attribute', async () => {
    const bytes = await parquet('parquet-tests-wkb.parquet', `SELECT 7 AS id, 'feature label' AS "properties", ST_AsWKB(ST_Point(1, 2)) AS wkb`);
    await db.setWorkspace('parquet_wkb', { crs: 'EPSG:4326', precisionGrid: 1e-7 });
    await db.loadParquet({ outputTableName: 'points', parquetBuffer: bytes, geometryColumn: 'wkb', sourceCrs: 'EPSG:4326' });
    expect((await db.getLayer('points')).features[0]).toMatchObject({
        id: 7, geometry: { type: 'Point', coordinates: [1, 2] }, properties: { properties: 'feature label' },
    });
});

it('imports one GeoParquet geometry without exposing auxiliary geometry or covering columns', async () => {
    const covering = { xmin: ['index_bbox', 'xmin'], ymin: ['index_bbox', 'ymin'],
        xmax: ['index_bbox', 'xmax'], ymax: ['index_bbox', 'ymax'] };
    const bytes = await parquet('multiple-geometry.parquet', `SELECT
        7 AS id, 'label' AS bbox, ST_AsWKB(ST_Point(1, 2)) AS geometry,
        ST_AsWKB(ST_Point(3, 4)) AS centroid,
        {xmin: 1::DOUBLE, ymin: 2::DOUBLE, xmax: 1::DOUBLE, ymax: 2::DOUBLE} AS index_bbox`, {
        version: '1.1.0', primary_column: 'geometry',
        columns: {
            geometry: { encoding: 'WKB', geometry_types: ['Point'], covering: { bbox: covering } },
            centroid: { encoding: 'WKB', geometry_types: ['Point'] },
        },
    });
    await db.setWorkspace('parquet_multi', { crs: 'EPSG:4326', precisionGrid: 1e-7 });
    const primary = await db.loadParquet({ outputTableName: 'primary', parquetBuffer: bytes });
    expect(primary.columns.map(({ name }) => name)).toEqual(['id', 'bbox', 'geometry']);
    expect((await db.getLayer('primary')).features[0]).toMatchObject({
        geometry: { type: 'Point', coordinates: [1, 2] }, properties: { bbox: 'label' },
    });
    await db.setWorkspace('parquet_secondary', { crs: 'EPSG:4326', precisionGrid: 1e-7 });
    const secondary = await db.loadParquet({ outputTableName: 'secondary', parquetBuffer: bytes, geometryColumn: 'centroid' });
    expect(secondary.columns.map(({ name }) => name)).toEqual(['id', 'bbox', 'geometry']);
    expect((await db.getLayer('secondary')).features[0].geometry).toEqual({ type: 'Point', coordinates: [3, 4] });
});

it('requires a source CRS for an unlisted geometry in a GeoParquet file', async () => {
    const bytes = await parquet('unlisted-geometry.parquet', `SELECT ST_AsWKB(ST_Point(1, 2)) AS center,
        ST_AsWKB(ST_Point(111319.49079327357, 222684.20850554405)) AS projected`, {
        version: '1.1.0', primary_column: 'center',
        columns: { center: { encoding: 'WKB', geometry_types: ['Point'] } },
    });
    await db.setWorkspace('parquet_unlisted', { crs: 'EPSG:4326', precisionGrid: 1e-7 });
    const params = { outputTableName: 'projected', parquetBuffer: bytes, geometryColumn: 'projected' };
    await expect(db.loadParquet(params)).rejects.toThrow(/Set sourceCrs.*metadata does not describe it/);
    await db.loadParquet({ ...params, sourceCrs: 'EPSG:3857' });
    expect((await db.getLayer('projected')).features[0].geometry).toEqual({ type: 'Point', coordinates: [1, 2] });
});
