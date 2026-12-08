import { AsyncDuckDB, AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';

import { GeoparquetTable } from '../../interfaces';
import { GeoparquetGeometryLayerType, LoadGeoparquetParams } from './interfaces';
import {
  DESCRIBE_PARQUET_QUERY,
  DISABLE_GEOPARQUET_CONVERSION_QUERY,
  LAT_LNG_GEOMETRY_EXPRESSION,
  LOAD_GEOPARQUET_QUERY,
  READ_GEO_METADATA_QUERY,
  RESET_GEOPARQUET_CONVERSION_QUERY,
  WKB_GEOMETRY_EXPRESSION,
  crsFromGeoparquetColumn,
} from './queries';
import { getColumnsFromDuckDbTableDescribe, qualifySqlTable, quoteSqlIdentifier } from '../../utils';
import { DEFAULT_GEO_COLUMN_NAME, DEFAULT_SOURCE_CRS, DEFAULT_WORKSPACE_CRS, DEFAULT_WORKSPACE_NAME } from '../../consts';

/** The parts of the GeoParquet `geo` metadata the loader reads. */
interface GeoMetadata {
  primary_column?: string;
  columns?: Record<string, Record<string, unknown>>;
}

/** Where the geometry of the output table comes from. */
type GeometryPlan =
  | { mode: 'none' }
  | { mode: 'wkb'; column: string; sourceCrs: string }
  | { mode: 'lat-lng'; latColumnName: string; longColumnName: string; sourceCrs: string };

/**
 * Loads a GeoParquet or plain Parquet file into DuckDB.
 *
 * The file is read by DuckDB directly, without converting it to text. Geometry is decoded from WKB, transformed to the
 * workspace CRS and indexed; every other column keeps its Parquet type.
 *
 * @throws {Error} Propagates load, validation and geometry failures raised while `exec` runs.
 * @example
 * const useCase = new LoadGeoparquetUseCase(db, conn);
 * const table = await useCase.exec({ geoparquetFileUrl: '/data/frames.parquet', outputTableName: 'frames' });
 * console.log(table.type); // 'points'
 */
export class LoadGeoparquetUseCase {
  /** DuckDB instance used to register and drop the file. */
  private db: AsyncDuckDB;
  /** Active DuckDB connection used to execute queries. */
  private conn: AsyncDuckDBConnection;

  /**
   * @param db - DuckDB instance that stores the registered file.
   * @param conn - DuckDB connection used for table creation and validation.
   */
  constructor(db: AsyncDuckDB, conn: AsyncDuckDBConnection) {
    this.db = db;
    this.conn = conn;
  }

  /**
   * Loads a Parquet file into a workspace table and returns the table's metadata.
   *
   * @param params - File source, output table, and optional geometry, CRS and column choices.
   * @returns Metadata of the created table, with a layer `type` when it has geometry.
   * @throws {Error} If no source or both sources are given, the fetch fails, the geometry column is missing or not
   * WKB-encoded, the CRS is unknown and `sourceCrs` is not given, a row has no geometry, geometry families are mixed,
   * or DuckDB rejects the file.
   * @example
   * const table = await useCase.exec({ geoparquetBuffer: bytes, outputTableName: 'frames', sourceCrs: 'EPSG:2263' });
   */
  async exec({
    geoparquetFileUrl,
    geoparquetBuffer,
    outputTableName,
    geometryColumn,
    geometryColumns,
    sourceCrs,
    columns,
    workspace = DEFAULT_WORKSPACE_NAME,
    workspaceCrs = DEFAULT_WORKSPACE_CRS,
  }: LoadGeoparquetParams & { workspaceCrs?: string }): Promise<GeoparquetTable> {
    if (!geoparquetFileUrl && !geoparquetBuffer) {
      throw new Error('Either geoparquetFileUrl or geoparquetBuffer must be provided');
    }
    if (geoparquetFileUrl && geoparquetBuffer) {
      throw new Error('Cannot provide both geoparquetFileUrl and geoparquetBuffer. Please provide only one.');
    }
    if (geometryColumn !== undefined && geometryColumns !== undefined) {
      throw new Error('Cannot provide both geometryColumn and geometryColumns. Please provide only one.');
    }

    let bytes: Uint8Array;
    if (geoparquetFileUrl) {
      const response = await fetch(geoparquetFileUrl);
      if (!response.ok) throw new Error(`HTTP error! Error to load ${geoparquetFileUrl}! Status: ${response.status}`);
      bytes = new Uint8Array(await response.arrayBuffer());
    } else if (geoparquetBuffer instanceof Uint8Array) {
      // DuckDB-Wasm transfers the buffer to its worker, which would detach the caller's copy.
      bytes = geoparquetBuffer.slice();
    } else {
      bytes = new Uint8Array(geoparquetBuffer as ArrayBuffer).slice();
    }

    const fileName = `temp_parquet_${Date.now()}_${Math.random().toString(36).slice(2, 11)}.parquet`;
    await this.db.registerFileBuffer(fileName, bytes);

    const qualifiedTableName = qualifySqlTable(workspace, outputTableName);
    let tableCreated = false;
    try {
      await this.conn.query(DISABLE_GEOPARQUET_CONVERSION_QUERY);

      const geo = await this.readGeoMetadata(fileName);
      const sourceColumns = getColumnsFromDuckDbTableDescribe((await this.conn.query(DESCRIBE_PARQUET_QUERY(fileName))).toArray());
      const sourceColumnNames = new Set(sourceColumns.map((c) => c.name));
      const plan = this.planGeometry({ geo, geometryColumn, geometryColumns, sourceCrs, sourceColumnNames });

      // Geometry columns other than the one used, and GeoParquet bbox covering columns, describe source-CRS
      // geometry and are not kept.
      const excluded = new Set<string>(Object.keys(geo?.columns ?? {}));
      for (const meta of Object.values(geo?.columns ?? {})) {
        const xmin = (meta.covering as { bbox?: { xmin?: unknown } } | undefined)?.bbox?.xmin;
        if (Array.isArray(xmin) && typeof xmin[0] === 'string') excluded.add(xmin[0]);
      }
      if (plan.mode === 'wkb') excluded.add(plan.column);

      let keptColumns: string[];
      if (columns) {
        for (const name of columns) {
          if (!sourceColumnNames.has(name)) throw new Error(`Column '${name}' not found in the Parquet file.`);
          if (excluded.has(name)) throw new Error(`Column '${name}' is a geometry or covering column and cannot be kept as an attribute.`);
        }
        keptColumns = columns;
      } else {
        keptColumns = sourceColumns.map((c) => c.name).filter((name) => !excluded.has(name));
      }
      if (plan.mode !== 'none' && keptColumns.includes(DEFAULT_GEO_COLUMN_NAME)) {
        throw new Error(`Column '${DEFAULT_GEO_COLUMN_NAME}' is not the geometry column, and the output table needs that name for its geometry. Leave it out with \`columns\`.`);
      }

      const geometryExpression = plan.mode === 'wkb'
        ? WKB_GEOMETRY_EXPRESSION(plan.column, plan.sourceCrs, workspaceCrs)
        : plan.mode === 'lat-lng'
          ? LAT_LNG_GEOMETRY_EXPRESSION(plan.longColumnName, plan.latColumnName, plan.sourceCrs, workspaceCrs)
          : null;

      const describeTableResponse = await this.conn.query(LOAD_GEOPARQUET_QUERY({
        fileName, tableName: outputTableName, workspace, keptColumns, geometryExpression,
      }));
      tableCreated = true;
      const tableColumns = getColumnsFromDuckDbTableDescribe(describeTableResponse.toArray());

      let type: GeoparquetGeometryLayerType | undefined;
      if (plan.mode !== 'none') {
        await this.ensureAllRowsHaveGeometry(qualifiedTableName);
        type = plan.mode === 'lat-lng' ? 'points' : await this.inferLayerType(qualifiedTableName, plan.column);
        const indexName = `idx_${outputTableName}_geometry`;
        await this.conn.query(`CREATE INDEX ${quoteSqlIdentifier(indexName)} ON ${qualifiedTableName} USING RTREE (${DEFAULT_GEO_COLUMN_NAME});`);
      }

      return { source: 'geoparquet', name: outputTableName, columns: tableColumns, type };
    } catch (error) {
      if (tableCreated) await this.conn.query(`DROP TABLE IF EXISTS ${qualifiedTableName}`);
      throw error;
    } finally {
      try {
        await this.conn.query(RESET_GEOPARQUET_CONVERSION_QUERY);
      } finally {
        await this.db.dropFile(fileName);
      }
    }
  }

  /**
   * Reads and parses the GeoParquet `geo` metadata of a registered file.
   *
   * @param fileName - DuckDB virtual file name.
   * @returns The parsed metadata, or `null` for a plain Parquet file.
   * @throws {Error} If the `geo` value is not valid JSON.
   */
  private async readGeoMetadata(fileName: string): Promise<GeoMetadata | null> {
    const row = (await this.conn.query(READ_GEO_METADATA_QUERY(fileName))).toArray()[0] as { geo?: unknown } | undefined;
    if (!row || row.geo == null) return null;
    try {
      return JSON.parse(String(row.geo)) as GeoMetadata;
    } catch (error) {
      const wrappedError = new Error(`The Parquet file's GeoParquet metadata is not valid JSON: ${error instanceof Error ? error.message : String(error)}`) as Error & { cause?: unknown };
      wrappedError.cause = error;
      throw wrappedError;
    }
  }

  /**
   * Decides where the output geometry comes from and in which CRS it is.
   *
   * @throws {Error} When the requested geometry column is missing or not WKB, or its CRS cannot be determined.
   */
  private planGeometry({ geo, geometryColumn, geometryColumns, sourceCrs, sourceColumnNames }: {
    geo: GeoMetadata | null;
    geometryColumn?: string;
    geometryColumns?: LoadGeoparquetParams['geometryColumns'];
    sourceCrs?: string;
    sourceColumnNames: Set<string>;
  }): GeometryPlan {
    if (geometryColumns) {
      const { latColumnName, longColumnName } = geometryColumns;
      if (!latColumnName?.trim() || !longColumnName?.trim()) {
        throw new Error('Both latColumnName and longColumnName must be provided when using latitude/longitude geometry columns.');
      }
      for (const name of [latColumnName, longColumnName]) {
        if (!sourceColumnNames.has(name)) throw new Error(`Column '${name}' not found in the Parquet file.`);
      }
      return { mode: 'lat-lng', latColumnName, longColumnName, sourceCrs: sourceCrs ?? DEFAULT_SOURCE_CRS };
    }

    const column = geometryColumn ?? geo?.primary_column;
    if (!column) return { mode: 'none' };
    if (!sourceColumnNames.has(column)) throw new Error(`Geometry column '${column}' not found in the Parquet file.`);

    const meta = geo?.columns?.[column];
    if (!meta) {
      if (geo) throw new Error(`Column '${column}' is not a geometry column in the file's GeoParquet metadata.`);
      // A plain Parquet file with a WKB column named by the caller.
      return { mode: 'wkb', column, sourceCrs: sourceCrs ?? DEFAULT_SOURCE_CRS };
    }

    const encoding = String(meta.encoding ?? '');
    if (encoding.toUpperCase() !== 'WKB') {
      throw new Error(`Geometry column '${column}' uses the '${encoding}' encoding; only WKB is supported.`);
    }
    if (sourceCrs) return { mode: 'wkb', column, sourceCrs };

    const crs = crsFromGeoparquetColumn(meta);
    if (crs === null) {
      throw new Error(`The GeoParquet metadata says the CRS of '${column}' is unknown; pass sourceCrs.`);
    }
    if (crs === undefined) {
      throw new Error(`The GeoParquet metadata gives a CRS for '${column}' without an identifier this loader can read; pass sourceCrs.`);
    }
    return { mode: 'wkb', column, sourceCrs: crs };
  }

  /**
   * Verifies that every row received a geometry.
   *
   * @param qualifiedTableName - Fully qualified name of the created table.
   * @throws {Error} If any row has no geometry.
   */
  private async ensureAllRowsHaveGeometry(qualifiedTableName: string): Promise<void> {
    const row = (await this.conn.query(`
      SELECT COUNT(*) AS total_rows, COUNT(${DEFAULT_GEO_COLUMN_NAME}) AS geometry_rows
      FROM ${qualifiedTableName}
    `)).toArray()[0] as { total_rows?: number | bigint; geometry_rows?: number | bigint } | undefined;
    const missing = Number(row?.total_rows ?? 0) - Number(row?.geometry_rows ?? 0);
    if (missing !== 0) throw new Error(`${missing} rows of the Parquet file have no geometry.`);
  }

  /**
   * Infers the single vector layer family of the created table.
   *
   * @param qualifiedTableName - Fully qualified name of the created table.
   * @param sourceColumn - Source geometry column, for error messages.
   * @returns The layer type.
   * @throws {Error} If the table is empty of geometry, the type is unsupported, or families are mixed.
   */
  private async inferLayerType(qualifiedTableName: string, sourceColumn: string): Promise<GeoparquetGeometryLayerType> {
    const rows = (await this.conn.query(`
      SELECT DISTINCT CAST(ST_GeometryType(${DEFAULT_GEO_COLUMN_NAME}) AS VARCHAR) AS geometry_type
      FROM ${qualifiedTableName}
      WHERE ${DEFAULT_GEO_COLUMN_NAME} IS NOT NULL
      ORDER BY geometry_type
    `)).toArray().map((r: { geometry_type?: unknown }) => String(r.geometry_type ?? '').toUpperCase());
    if (rows.length === 0) throw new Error(`Could not infer a layer type from '${sourceColumn}': the file has no rows.`);

    const families = new Set<GeoparquetGeometryLayerType>();
    for (const geometryType of rows) {
      if (geometryType === 'POINT' || geometryType === 'MULTIPOINT') families.add('points');
      else if (geometryType === 'LINESTRING' || geometryType === 'MULTILINESTRING') families.add('polylines');
      else if (geometryType === 'POLYGON' || geometryType === 'MULTIPOLYGON') families.add('polygons');
      else throw new Error(`Unsupported geometry type '${geometryType}' in column '${sourceColumn}'.`);
    }
    if (families.size !== 1) throw new Error(`Column '${sourceColumn}' mixes geometry families: ${rows.join(', ')}.`);
    return Array.from(families)[0];
  }
}
