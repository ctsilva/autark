/**
 * @module LoadTabular
 * Shared loader for row-based text formats: CSV and JSON.
 *
 * Both formats arrive as text, either fetched from a URL or serialized from
 * memory, and are registered with DuckDB as a temporary file. This module does
 * the work that does not depend on the format: it builds the `CREATE TABLE`
 * statement, optionally adds a geometry column from latitude/longitude columns
 * or from WKT, checks that every row received a geometry, infers the layer type
 * of WKT geometry, adds an R-tree index, and drops the table again if any step
 * fails. A {@link TabularFormat} supplies the rest: the DuckDB function that
 * reads the file and the file extension.
 */
import { AsyncDuckDB, AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';
import type { LayerType } from '@urban-toolkit/autk-core';

import { DEFAULT_GEO_COLUMN_NAME } from '../consts';
import { Column } from '../interfaces';
import { getColumnsFromDuckDbTableDescribe, qualifySqlTable, quoteSqlIdentifier, quoteSqlLiteral } from '../utils';

/** Builds point geometry from columns named `Latitude` and `Longitude`. */
export type DefaultLatLngGeometryColumns = true;

/** Builds point geometry from named latitude and longitude columns. */
export interface LatLngGeometryColumns {
  /** Name of the column that stores latitude values. */
  latColumnName: string;
  /** Name of the column that stores longitude values. */
  longColumnName: string;
}

/** Builds geometry from one column of WKT text. The layer type is inferred from the parsed geometry. */
export interface WktGeometryColumns {
  /** Name of the column that stores WKT text such as `POINT(...)` or `POLYGON(...)`. */
  wktColumnName: string;
}

/**
 * Ways to derive geometry while loading rows: `true` for the default
 * `Latitude` and `Longitude` columns, or an object naming coordinate or WKT columns.
 */
export type TabularGeometryColumns = DefaultLatLngGeometryColumns | LatLngGeometryColumns | WktGeometryColumns;

/** Layer types that rows can produce. Rasters are never inferred from rows. */
export type TabularGeometryLayerType = Extract<LayerType, 'points' | 'polylines' | 'polygons'>;

/** How DuckDB reads one text format. */
export interface TabularFormat {
  /** Format name used in error messages, such as `CSV`. */
  label: string;
  /** Extension of the temporary file, such as `csv`. */
  extension: string;
  /** Builds the DuckDB table function call that reads the file at `path`. */
  readExpression(path: string): string;
}

/** A validated geometry strategy. */
export type ResolvedGeometryColumns =
  | { mode: 'lat-lng'; latColumnName: string; longColumnName: string }
  | { mode: 'wkt'; wktColumnName: string };

/** Inputs to {@link loadTabularText}. */
export interface LoadTabularTextParams {
  /** File content in the given format. */
  text: string;
  /** Name of the table to create inside `workspace`. */
  outputTableName: string;
  /** Optional geometry strategy. */
  geometryColumns?: TabularGeometryColumns;
  /** CRS of the source coordinates or WKT. */
  sourceCrs: string;
  /** CRS of the workspace geometry column. */
  workspaceCrs: string;
  /** Workspace schema that holds the table. */
  workspace: string;
}

/** What {@link loadTabularText} creates: the table's columns and, when it has geometry, its layer type. */
export interface LoadedTabularTable {
  columns: Column[];
  type: TabularGeometryLayerType | undefined;
}

/**
 * Fetches a file as text.
 *
 * @param url Address of the file.
 * @returns The response body.
 * @throws If the request fails or the response status is not OK.
 */
export async function fetchTabularText(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP error! Error to load ${url}! Status: ${response.status}`);
  return response.text();
}

/**
 * Checks that exactly one of a URL and in-memory data was given.
 *
 * @param url URL option value.
 * @param data In-memory data option value.
 * @param names Option names used in the error messages, such as `['csvFileUrl', 'csvObject']`.
 * @throws If neither or both are given.
 */
export function requireOneTabularSource(url: unknown, data: unknown, [urlName, dataName]: [string, string]): void {
  if (!url && !data) throw new Error(`Either ${urlName} or ${dataName} must be provided`);
  if (url && data) throw new Error(`Cannot provide both ${urlName} and ${dataName}. Please provide only one.`);
}

/**
 * Normalizes and validates a geometry strategy.
 *
 * @param geometryColumns Strategy given by the caller.
 * @param label Format name used in error messages.
 * @returns The strategy with default column names filled in, or `null` for a table without geometry.
 * @throws If a required column name is empty.
 */
export function resolveGeometryColumns(geometryColumns: TabularGeometryColumns | undefined, label: string): ResolvedGeometryColumns | null {
  if (!geometryColumns) return null;
  if (geometryColumns === true) return { mode: 'lat-lng', latColumnName: 'Latitude', longColumnName: 'Longitude' };
  if ('wktColumnName' in geometryColumns) {
    if (!geometryColumns.wktColumnName.trim()) {
      throw new Error(`wktColumnName must be provided when using ${label} WKT geometry columns.`);
    }
    return { mode: 'wkt', wktColumnName: geometryColumns.wktColumnName };
  }
  if (!geometryColumns.latColumnName.trim() || !geometryColumns.longColumnName.trim()) {
    throw new Error(`Both latColumnName and longColumnName must be provided when using ${label} latitude/longitude geometry columns.`);
  }
  return { mode: 'lat-lng', latColumnName: geometryColumns.latColumnName, longColumnName: geometryColumns.longColumnName };
}

/**
 * Builds the SQL that creates the table from a read expression and describes it.
 *
 * Without geometry the statement replaces an existing table of the same name.
 * With geometry it adds a column named {@link DEFAULT_GEO_COLUMN_NAME},
 * transformed from `sourceCrs` to `targetCrs`, and fails if the table exists.
 *
 * @param params.readExpression DuckDB table function call that reads the rows, from {@link TabularFormat.readExpression}.
 * @param params.tableName Unqualified table name.
 * @param params.workspace Workspace schema.
 * @param params.geometry Validated geometry strategy, or `null`.
 * @param params.sourceCrs CRS of the coordinates or WKT.
 * @param params.targetCrs CRS of the workspace.
 * @returns SQL that creates the table and ends with `DESCRIBE`.
 */
export function loadTabularQuery({ readExpression, tableName, workspace, geometry, sourceCrs, targetCrs }: {
  readExpression: string;
  tableName: string;
  workspace: string;
  geometry: ResolvedGeometryColumns | null;
  sourceCrs: string;
  targetCrs: string;
}): string {
  const qualifiedTableName = qualifySqlTable(workspace, tableName);
  if (!geometry) {
    return `
        CREATE OR REPLACE TABLE ${qualifiedTableName} AS
            SELECT * FROM ${readExpression};

        DESCRIBE ${qualifiedTableName};
  `;
  }
  const source = geometry.mode === 'lat-lng'
    ? `ST_Point(CAST(${quoteSqlIdentifier(geometry.longColumnName)} AS DOUBLE), CAST(${quoteSqlIdentifier(geometry.latColumnName)} AS DOUBLE))`
    : `ST_GeomFromText(CAST(${quoteSqlIdentifier(geometry.wktColumnName)} AS VARCHAR))`;
  return `
    CREATE TABLE ${qualifiedTableName} AS
      SELECT
          *,
          ST_Transform(
              ${source},
              ${quoteSqlLiteral(sourceCrs)},
              ${quoteSqlLiteral(targetCrs)},
              always_xy := true
          ) AS ${DEFAULT_GEO_COLUMN_NAME}
      FROM ${readExpression};

    DESCRIBE ${qualifiedTableName};
  `;
}

/**
 * Loads text in the given format into a new table.
 *
 * The text is registered as a temporary DuckDB file, which is dropped when
 * loading ends. When a geometry strategy is given, every row must receive a
 * geometry, WKT must contain a single geometry family, and the geometry column
 * gets an R-tree index. On failure the table is dropped and geometry errors
 * name the columns involved.
 *
 * @param db DuckDB instance that holds the temporary file.
 * @param conn Connection that runs the statements.
 * @param format How DuckDB reads the text.
 * @param params Text, table name, geometry strategy and CRSs.
 * @returns The created table's columns and layer type.
 * @throws If a geometry column name is empty, a row gets no geometry, WKT has an unsupported or mixed type, or DuckDB rejects the data.
 */
export async function loadTabularText(
  db: AsyncDuckDB,
  conn: AsyncDuckDBConnection,
  format: TabularFormat,
  { text, outputTableName, geometryColumns, sourceCrs, workspaceCrs, workspace }: LoadTabularTextParams,
): Promise<LoadedTabularTable> {
  const geometry = resolveGeometryColumns(geometryColumns, format.label);
  const path = `temp_${format.extension}_${Date.now()}_${Math.random().toString(36).slice(2, 11)}.${format.extension}`;
  await db.registerFileText(path, text);

  const qualifiedTableName = qualifySqlTable(workspace, outputTableName);
  const query = loadTabularQuery({
    readExpression: format.readExpression(path), tableName: outputTableName, workspace, geometry, sourceCrs, targetCrs: workspaceCrs,
  });
  let tableCreated = false;
  try {
    const columns = getColumnsFromDuckDbTableDescribe((await conn.query(query)).toArray());
    tableCreated = true;
    let type: TabularGeometryLayerType | undefined;
    if (geometry) {
      await ensureAllRowsHaveGeometry(conn, qualifiedTableName);
      type = geometry.mode === 'wkt' ? await inferWktLayerType(conn, qualifiedTableName, geometry.wktColumnName) : 'points';
      const indexName = `idx_${outputTableName}_geometry`;
      await conn.query(`CREATE INDEX ${quoteSqlIdentifier(indexName)} ON ${qualifiedTableName} USING RTREE (${DEFAULT_GEO_COLUMN_NAME});`);
    }
    return { columns, type };
  } catch (error) {
    if (tableCreated) await conn.query(`DROP TABLE IF EXISTS ${qualifiedTableName}`);
    if (!geometry) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const columns = geometry.mode === 'wkt'
      ? `WKT column '${geometry.wktColumnName}'`
      : `latitude/longitude columns '${geometry.latColumnName}' and '${geometry.longColumnName}'`;
    const wrapped = new Error(`Failed to load ${format.label} geometry from ${columns}: ${message}`) as Error & { cause?: unknown };
    wrapped.cause = error;
    throw wrapped;
  } finally {
    await db.dropFile(path);
  }
}

/** Throws when any row of the table has a null geometry. */
async function ensureAllRowsHaveGeometry(conn: AsyncDuckDBConnection, qualifiedTableName: string): Promise<void> {
  const response = await conn.query(`
      SELECT COUNT(*) AS total_rows, COUNT(${DEFAULT_GEO_COLUMN_NAME}) AS geometry_rows
      FROM ${qualifiedTableName}
    `);
  const row = response.toArray()[0] as { total_rows?: number | bigint; geometry_rows?: number | bigint } | undefined;
  const totalRows = Number(row?.total_rows ?? 0);
  const geometryRows = Number(row?.geometry_rows ?? 0);
  if (totalRows !== geometryRows) {
    throw new Error(`Geometry creation produced ${totalRows - geometryRows} null geometries.`);
  }
}

/**
 * Infers the layer type of the table's WKT-derived geometry.
 *
 * @throws If there is no geometry, a geometry type is not a point, line or polygon type, or the families are mixed.
 */
async function inferWktLayerType(conn: AsyncDuckDBConnection, qualifiedTableName: string, wktColumnName: string): Promise<TabularGeometryLayerType> {
  const response = await conn.query(`
      SELECT DISTINCT CAST(ST_GeometryType(${DEFAULT_GEO_COLUMN_NAME}) AS VARCHAR) AS geometry_type
      FROM ${qualifiedTableName}
      WHERE ${DEFAULT_GEO_COLUMN_NAME} IS NOT NULL
      ORDER BY geometry_type
    `);
  const rawGeometryTypes = response.toArray().map((row: { geometry_type?: unknown }) => String(row.geometry_type ?? '').toUpperCase());
  if (rawGeometryTypes.length === 0) {
    throw new Error(`Could not infer a layer type from WKT column '${wktColumnName}' because no non-null geometries were created.`);
  }
  const families: Record<string, TabularGeometryLayerType> = {
    POINT: 'points', MULTIPOINT: 'points',
    LINESTRING: 'polylines', MULTILINESTRING: 'polylines',
    POLYGON: 'polygons', MULTIPOLYGON: 'polygons',
  };
  const inferred = new Set<TabularGeometryLayerType>();
  for (const rawGeometryType of rawGeometryTypes) {
    const family = families[rawGeometryType];
    if (!family) throw new Error(`Unsupported WKT geometry type '${rawGeometryType}' in column '${wktColumnName}'.`);
    inferred.add(family);
  }
  if (inferred.size !== 1) {
    throw new Error(`WKT column '${wktColumnName}' contains mixed geometry families: ${rawGeometryTypes.join(', ')}.`);
  }
  return [...inferred][0];
}
