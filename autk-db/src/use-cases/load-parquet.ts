import type { AsyncDuckDB, AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';

import { DEFAULT_SOURCE_CRS } from '../consts';
import type { UserTable } from '../interfaces';
import { getColumnsFromDuckDbTableDescribe, qualifySqlTable, quoteSqlIdentifier, quoteSqlLiteral } from '../utils';

type VectorFamily = 'points' | 'polylines' | 'polygons';

/** DuckDB input for a tabular Parquet file or a GeoParquet layer with a WKB geometry column. */
export type LoadParquetParams = {
    outputTableName: string;
    /** Selects a WKB column explicitly. A column outside the GeoParquet metadata requires sourceCrs. */
    geometryColumn?: string;
    /** Overrides the source CRS. GeoParquet without a CRS entry defaults to WGS 84 longitude/latitude. */
    sourceCrs?: string;
    /** Declares the geometry family when an empty file has no populated geometries or metadata types. */
    layerType?: VectorFamily;
} & (
    { parquetFileUrl: string; parquetBuffer?: never } |
    { parquetBuffer: ArrayBuffer | Uint8Array; parquetFileUrl?: never }
);

interface GeoColumn {
    encoding?: string;
    geometry_types?: string[];
    crs?: { id?: { authority?: string; code?: string | number } } | null;
    covering?: { bbox?: Record<string, unknown> };
}

interface GeoMetadata {
    primary_column: string;
    columns: Record<string, GeoColumn>;
}

let nextFile = 0;

export async function readParquetInput(params: LoadParquetParams): Promise<Uint8Array> {
    const { parquetBuffer, parquetFileUrl } = params;
    if ((parquetBuffer === undefined) === (parquetFileUrl === undefined)) {
        throw new Error('Provide one Parquet file URL or buffer.');
    }
    if (parquetBuffer !== undefined) {
        // DuckDB transfers ownership of the registered buffer to its worker.
        return Uint8Array.from(parquetBuffer instanceof Uint8Array ? parquetBuffer : new Uint8Array(parquetBuffer));
    }
    const response = await fetch(parquetFileUrl!);
    if (!response.ok) throw new Error(`Could not load Parquet file. HTTP status ${response.status}.`);
    return new Uint8Array(await response.arrayBuffer());
}

/** Imports into the active transaction and uses DuckDB to keep columns and geometries in SQL. */
export async function loadParquetTable(
    db: AsyncDuckDB, conn: AsyncDuckDBConnection, options: LoadParquetParams, bytes: Uint8Array,
    workspace: string, workspaceCrs: string,
): Promise<UserTable> {
    const filename = `autk_import_${Date.now()}_${++nextFile}.parquet`;
    const file = quoteSqlLiteral(filename);
    const input = `read_parquet(${file})`;
    const table = qualifySqlTable(workspace, options.outputTableName);
    await db.registerFileBuffer(filename, bytes);
    try {
        const rawColumns = getColumnsFromDuckDbTableDescribe((await conn.query(`DESCRIBE SELECT * FROM ${input}`)).toArray());
        const metadata = await readGeoMetadata(conn, file);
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
        if (metadata && !geoColumn && options.sourceCrs === undefined) {
            throw new Error(`Set sourceCrs for Parquet geometry column "${geometryColumn}" because the GeoParquet metadata does not describe it.`);
        }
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
        const families = new Set((types.length ? types : geoColumn?.geometry_types ?? []).map(vectorFamily));
        if (families.size > 1 || (options.layerType && families.size && !families.has(options.layerType))) {
            throw new Error('A Parquet map layer requires a single point, line, or polygon geometry family.');
        }
        const type = options.layerType ?? families.values().next().value;
        const columns = getColumnsFromDuckDbTableDescribe((await conn.query(`DESCRIBE ${table}`)).toArray());
        return { source: 'user', name: options.outputTableName, columns, type, layerAttributes: 'columns' };
    } finally {
        await db.dropFile(filename);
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

async function readGeoMetadata(conn: AsyncDuckDBConnection, file: string): Promise<GeoMetadata | undefined> {
    const rows = (await conn.query(`SELECT decode(value) AS metadata FROM parquet_kv_metadata(${file}) WHERE key = 'geo'::BLOB`)).toArray();
    if (!rows.length) return undefined;
    const metadata = JSON.parse(String(rows[0].metadata)) as Partial<GeoMetadata>;
    if (!metadata || typeof metadata.primary_column !== 'string' || !metadata.columns ||
        !Object.prototype.hasOwnProperty.call(metadata.columns, metadata.primary_column) || !metadata.columns[metadata.primary_column]) {
        throw new Error('Invalid GeoParquet spatial metadata.');
    }
    return metadata as GeoMetadata;
}

function metadataCrs(column?: GeoColumn): string {
    if (column?.crs === undefined) return DEFAULT_SOURCE_CRS;
    const id = column.crs?.id;
    if (id?.authority && id.code !== undefined) return `${id.authority}:${id.code}`;
    throw new Error('GeoParquet has no registered CRS identifier. Set sourceCrs explicitly.');
}

function isGeometryType(type: string): boolean {
    return type === 'GEOMETRY' || type.startsWith('GEOMETRY(');
}

function vectorFamily(type: string): VectorFamily {
    switch (type.toUpperCase().replace(/\s+Z?M?$/, '')) {
        case 'POINT':
        case 'MULTIPOINT': return 'points';
        case 'LINESTRING':
        case 'MULTILINESTRING': return 'polylines';
        case 'POLYGON':
        case 'MULTIPOLYGON': return 'polygons';
        default: throw new Error(`Unsupported Parquet geometry type "${type}".`);
    }
}
