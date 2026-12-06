/**
 * @module LoadParquet
 * Loads a Parquet or GeoParquet file into a DuckDB workspace table.
 *
 * `AutkDb.loadParquet` reads the file with `readParquetInput`, then calls `loadParquetTable`, which registers the
 * bytes as a temporary DuckDB file and builds the table with `read_parquet`, so columns and geometries are converted
 * in SQL. The geometry column comes from the options, then the GeoParquet `geo` metadata, then the first DuckDB
 * `GEOMETRY` column. WKB values are decoded, transformed to the workspace CRS when the source CRS differs, and
 * stored in a column named `geometry`. Other geometry columns described by the GeoParquet metadata, and their bbox
 * covering columns, are left out. The layer type comes from the geometry types in the table and must be a single
 * family: points, polylines or polygons.
 */

import type { AsyncDuckDB, AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';
import { mapGeometryTypeToLayerType } from '@urban-toolkit/autk-core';

import { DEFAULT_SOURCE_CRS } from '../consts';
import type { UserTable } from '../interfaces';
import { getColumnsFromDuckDbTableDescribe, qualifySqlTable, quoteSqlIdentifier, quoteSqlLiteral } from '../utils';

/** Layer families a Parquet geometry column can map to. */
type VectorFamily = 'points' | 'polylines' | 'polygons';

/** DuckDB input for a tabular Parquet file or a GeoParquet layer with a WKB geometry column. */
export type LoadParquetParams = {
    /** Table to create in the workspace. An existing table with this name is replaced. */
    outputTableName: string;
    /**
     * Selects a WKB or DuckDB GEOMETRY column explicitly. A column without GeoParquet metadata requires sourceCrs.
     */
    geometryColumn?: string;
    /** Overrides the source CRS. GeoParquet without a CRS entry defaults to WGS 84 longitude/latitude. */
    sourceCrs?: string;
    /** Declares the geometry family when an empty file has no populated geometries or metadata types. */
    layerType?: VectorFamily;
} & (
    // Exactly one source: a URL to fetch, or a buffer that is copied.
    { parquetFileUrl: string; parquetBuffer?: never } |
    { parquetBuffer: ArrayBuffer | Uint8Array; parquetFileUrl?: never }
);

/** One column entry of the GeoParquet `geo` metadata, limited to the fields this module reads. */
interface GeoColumn {
    /** Geometry encoding. Only WKB is accepted for binary columns. */
    encoding?: string;
    /** Declared geometry types. Used to pick the layer type when the table has no geometries. */
    geometry_types?: string[];
    /** CRS of the column. Missing means WGS 84; null, or a CRS without an id, is rejected. */
    crs?: GeoCrs | null;
    /** Covering columns. Only a bbox covering is read, to leave its column out of the attributes. */
    covering?: { bbox?: Record<string, unknown> };
}

interface GeoCrs {
    id?: GeoCrsId;
    ids?: GeoCrsId[];
    source_crs?: GeoCrs;
    type?: string;
}

interface GeoCrsId { authority?: string; code?: string | number }

/** The GeoParquet `geo` file metadata. */
interface GeoMetadata {
    /** Name of the primary geometry column. */
    primary_column: string;
    /** Metadata of each geometry column, by name. */
    columns: Record<string, GeoColumn>;
}

/** Counter that keeps temporary file names unique. */
let nextFile = 0;

/**
 * Reads the Parquet file content from a URL or a buffer.
 *
 * @param params - Load parameters. Exactly one of `parquetFileUrl` and `parquetBuffer` must be set.
 * @returns The file bytes. A given buffer is copied, so the caller's buffer stays usable.
 * @throws {Error} When both or neither source is set, or the HTTP response status is not OK. A failed fetch also
 * rejects.
 */
export async function readParquetInput(params: LoadParquetParams): Promise<Uint8Array> {
    const { parquetBuffer, parquetFileUrl } = params;
    if ((parquetBuffer === undefined) === (parquetFileUrl === undefined)) {
        throw new Error('Provide one Parquet file URL or buffer.');
    }
    if (parquetBuffer !== undefined) {
        // DuckDB transfers ownership of the registered buffer to its worker.
        return parquetBuffer instanceof Uint8Array ? new Uint8Array(parquetBuffer) : new Uint8Array(parquetBuffer.slice(0));
    }
    const response = await fetch(parquetFileUrl!);
    if (!response.ok) throw new Error(`Could not load Parquet file. HTTP status ${response.status}.`);
    return new Uint8Array(await response.arrayBuffer());
}

/**
 * Imports into the active transaction and uses DuckDB to keep columns and geometries in SQL.
 *
 * Without a geometry column the file becomes a plain table. Otherwise the table holds the non-spatial columns plus
 * a `geometry` column in the workspace CRS. The temporary DuckDB file is dropped whether or not the import succeeds.
 *
 * @param db - DuckDB instance the bytes are registered with as a temporary file.
 * @param conn - Connection that runs the queries.
 * @param options - Load parameters: table name, geometry column, source CRS and layer type.
 * @param bytes - Parquet file content, as returned by `readParquetInput`.
 * @param workspace - Workspace schema that receives the table.
 * @param workspaceCrs - CRS the geometries are transformed to.
 * @returns Table metadata. A spatial import also sets the layer `type` and `layerAttributes: 'columns'`.
 * @throws {Error} When `layerType` or `sourceCrs` is set but the file has no geometry column; the geometry column
 * is missing or holds neither WKB nor DuckDB GEOMETRY values; the file has GeoParquet metadata that does not
 * describe the geometry column and `sourceCrs` is not set; the GeoParquet metadata or its CRS is not usable; another
 * column is named `geometry` in any letter case; the geometries mix point, line and polygon families or do not match
 * `layerType`; or DuckDB rejects a query.
 */
export async function loadParquetTable(
    db: AsyncDuckDB, conn: AsyncDuckDBConnection, options: LoadParquetParams, bytes: Uint8Array,
    workspace: string, workspaceCrs: string,
): Promise<UserTable> {
    const filename = `autk_import_${Date.now()}_${++nextFile}.parquet`;
    const file = quoteSqlLiteral(filename);
    const input = `read_parquet(${file})`;
    const table = qualifySqlTable(workspace, options.outputTableName);
    await db.registerFileBuffer(filename, bytes);
    let restoreGeoConversion = false;
    try {
        // Read the footer without DuckDB interpreting malformed spatial metadata.
        const state = await conn.query("SELECT current_setting('enable_geoparquet_conversion')::BOOLEAN AS enabled");
        restoreGeoConversion = state.toArray()[0]?.enabled === true;
        if (restoreGeoConversion) await conn.query('SET enable_geoparquet_conversion = false');
        const geo = await readGeoMetadata(conn, file);
        if (geo === null && options.geometryColumn && !options.sourceCrs) {
            throw new Error('Invalid GeoParquet metadata. Set sourceCrs for the selected geometry column.');
        }
        if (geo !== null && restoreGeoConversion) {
            await conn.query('SET enable_geoparquet_conversion = true');
            restoreGeoConversion = false;
        }
        const metadata = geo ?? undefined;
        const rawColumns = getColumnsFromDuckDbTableDescribe((await conn.query(`DESCRIBE SELECT * FROM ${input}`)).toArray());
        // Prefer the option, then the GeoParquet primary column, then the first DuckDB GEOMETRY column.
        const geometryColumn = options.geometryColumn ?? metadata?.primary_column
            ?? rawColumns.find(({ type }) => isGeometryType(type))?.name;
        if (!geometryColumn) {
            if (options.layerType || options.sourceCrs) throw new Error('A spatial Parquet import requires a geometry column.');
            await conn.query(`CREATE OR REPLACE TABLE ${table} AS SELECT * FROM ${input}`);
            return { source: 'user', name: options.outputTableName, columns: rawColumns };
        }

        const sourceColumn = rawColumns.find(({ name }) => name === geometryColumn);
        if (!sourceColumn) throw new Error(`Parquet geometry column "${geometryColumn}" is missing.`);
        const geoColumn = metadata && Object.prototype.hasOwnProperty.call(metadata.columns, geometryColumn)
            ? metadata.columns[geometryColumn] : undefined;
        if (!isGeometryType(sourceColumn.type) && (sourceColumn.type !== 'BLOB' || (geoColumn?.encoding && geoColumn.encoding !== 'WKB'))) {
            throw new Error(`Parquet geometry column "${geometryColumn}" requires WKB or DuckDB geometry values.`);
        }
        if (!geoColumn && options.sourceCrs === undefined) {
            throw new Error(`Set sourceCrs for Parquet geometry column "${geometryColumn}" because the GeoParquet metadata does not describe it.`);
        }
        // Keep only the chosen geometry, renamed to `geometry`; other geometry and bbox covering columns are dropped.
        const spatialColumns = new Set([geometryColumn, ...Object.keys(metadata?.columns ?? {})]);
        for (const column of Object.values(metadata?.columns ?? {})) {
            const covering = coveringColumn(column);
            if (covering !== undefined) spatialColumns.add(covering);
        }
        const attributes = rawColumns.filter(({ name }) => !spatialColumns.has(name));
        if (attributes.some(({ name }) => name.toLowerCase() === 'geometry')) {
            throw new Error('A separate Parquet attribute already uses the name "geometry".');
        }
        const column = quoteSqlIdentifier(geometryColumn);
        const expression = isGeometryType(sourceColumn.type) ? `CAST(${column} AS GEOMETRY)` : `ST_GeomFromWKB(${column})`;
        const sourceCrs = options.sourceCrs ?? metadataCrs(geoColumn);
        const projected = sourceCrs === workspaceCrs ? expression
            : `ST_Transform(${expression}, ${quoteSqlLiteral(sourceCrs)}, ${quoteSqlLiteral(workspaceCrs)}, always_xy := true)`;
        const selections = [...attributes.map(({ name }) => quoteSqlIdentifier(name)), `${projected} AS geometry`];
        await conn.query(`CREATE OR REPLACE TABLE ${table} AS SELECT ${selections.join(', ')} FROM ${input}`);

        const types = (await conn.query(`SELECT DISTINCT ST_GeometryType(geometry)::VARCHAR AS kind FROM ${table} WHERE geometry IS NOT NULL`))
            .toArray().map(row => String(row.kind));
        // An empty table has no geometries to inspect, so fall back to the types in the metadata.
        const families = new Set((types.length ? types : geoColumn?.geometry_types ?? []).map(vectorFamily));
        if (families.size > 1 || (options.layerType && families.size && !families.has(options.layerType))) {
            throw new Error('A Parquet map layer requires a single point, line, or polygon geometry family.');
        }
        const type = options.layerType ?? families.values().next().value;
        if (!type) throw new Error('Set layerType for a Parquet layer without populated geometries or declared geometry types.');
        const columns = getColumnsFromDuckDbTableDescribe((await conn.query(`DESCRIBE ${table}`)).toArray());
        return { source: 'user', name: options.outputTableName, columns, type, layerAttributes: 'columns' };
    } finally {
        try {
            if (restoreGeoConversion) await conn.query('SET enable_geoparquet_conversion = true');
        } finally {
            await db.dropFile(filename);
        }
    }
}

/** A GeoParquet bbox covering uses one top-level struct for all coordinate bounds. */
function coveringColumn(column: GeoColumn): string | undefined {
    const bbox = column?.covering?.bbox;
    if (!bbox) return undefined;
    const xmin = bbox.xmin;
    if (!Array.isArray(xmin) || xmin.length !== 2 || typeof xmin[0] !== 'string') return undefined;
    const name = xmin[0];
    return ['xmin', 'ymin', 'xmax', 'ymax'].every(field => {
        const path = bbox[field];
        return Array.isArray(path) && path.length === 2 && path[0] === name && path[1] === field;
    }) ? name : undefined;
}

/** Returns null for malformed metadata and undefined for files without the GeoParquet key. */
async function readGeoMetadata(conn: AsyncDuckDBConnection, file: string): Promise<GeoMetadata | null | undefined> {
    const rows = (await conn.query(`SELECT decode(value) AS metadata FROM parquet_kv_metadata(${file}) WHERE key = 'geo'::BLOB`)).toArray();
    if (!rows.length) return undefined;
    let metadata: Partial<GeoMetadata>;
    try {
        metadata = JSON.parse(String(rows[0].metadata));
    } catch (error) {
        if (error instanceof SyntaxError) return null;
        throw error;
    }
    if (!metadata || typeof metadata.primary_column !== 'string' || !metadata.columns ||
        !Object.prototype.hasOwnProperty.call(metadata.columns, metadata.primary_column) || !metadata.columns[metadata.primary_column]) {
        return null;
    }
    return metadata as GeoMetadata;
}

/** Returns the column CRS as `AUTHORITY:CODE`. A missing CRS means WGS 84; one without an id throws. */
function metadataCrs(column?: GeoColumn): string {
    if (column?.crs === undefined) return DEFAULT_SOURCE_CRS;
    const crs = column.crs;
    const candidates = [crs?.id, ...(Array.isArray(crs?.ids) ? crs.ids : [])];
    if (crs?.type === 'BoundCRS') {
        candidates.push(crs.source_crs?.id, ...(Array.isArray(crs.source_crs?.ids) ? crs.source_crs.ids : []));
    }
    const id = candidates.find(id => id?.authority && id.code !== undefined);
    if (id) return `${id.authority}:${id.code}`;
    throw new Error('GeoParquet has no registered CRS identifier. Set sourceCrs explicitly.');
}

/** Whether a DuckDB column type is `GEOMETRY`, with or without type parameters. */
function isGeometryType(type: string): boolean {
    return type === 'GEOMETRY' || type.startsWith('GEOMETRY(');
}

/** Maps a geometry type name, ignoring a Z, M or ZM suffix, to its layer family. Throws for other types. */
const geometryNames = {
    POINT: 'Point', MULTIPOINT: 'MultiPoint',
    LINESTRING: 'LineString', MULTILINESTRING: 'MultiLineString',
    POLYGON: 'Polygon', MULTIPOLYGON: 'MultiPolygon', GEOMETRYCOLLECTION: 'GeometryCollection',
} as const;

function vectorFamily(type: string): VectorFamily {
    const name = type.toUpperCase().replace(/\s+Z?M?$/, '').replace(/_/g, '');
    const normalized = geometryNames[name as keyof typeof geometryNames];
    if (!normalized) throw new Error(`Unsupported Parquet geometry type "${type}".`);
    return mapGeometryTypeToLayerType(normalized);
}
