import { DEFAULT_GEO_COLUMN_NAME } from '../../consts';
import { qualifySqlTable, quoteSqlIdentifier, quoteSqlLiteral } from '../../utils';

/**
 * DuckDB's spatial extension converts GeoParquet geometry columns on read. This build fails on files whose metadata
 * omits `crs` (which the specification allows), so the loader turns the conversion off and decodes WKB itself.
 */
export const DISABLE_GEOPARQUET_CONVERSION_QUERY = 'SET enable_geoparquet_conversion = false;';

/** Restores DuckDB's default GeoParquet conversion. */
export const RESET_GEOPARQUET_CONVERSION_QUERY = 'RESET enable_geoparquet_conversion;';

/**
 * Builds the SQL that reads the GeoParquet `geo` key from a Parquet file's key-value metadata.
 *
 * @param fileName - DuckDB virtual file name of the registered Parquet file.
 * @returns A query returning one row with a `geo` column, or no rows for a plain Parquet file.
 * @example
 * const sql = READ_GEO_METADATA_QUERY('frames.parquet');
 */
export const READ_GEO_METADATA_QUERY = (fileName: string) => `
  SELECT decode(value) AS geo
  FROM parquet_kv_metadata(${quoteSqlLiteral(fileName)})
  WHERE decode(key) = 'geo'
  LIMIT 1;
`;

/**
 * Builds the SQL that describes the columns of a registered Parquet file.
 *
 * @param fileName - DuckDB virtual file name of the registered Parquet file.
 * @returns A `DESCRIBE` query over `read_parquet`.
 */
export const DESCRIBE_PARQUET_QUERY = (fileName: string) => `DESCRIBE SELECT * FROM read_parquet(${quoteSqlLiteral(fileName)});`;

/** Inputs of {@link LOAD_GEOPARQUET_QUERY}. */
export interface LoadGeoparquetQueryParams {
  /** DuckDB virtual file name of the registered Parquet file. */
  fileName: string;
  /** Unqualified target table name. */
  tableName: string;
  /** Workspace schema of the target table. */
  workspace: string;
  /** Source columns to keep as they are, in order. */
  keptColumns: string[];
  /** SQL expression producing the workspace geometry, or `null` for a table without geometry. */
  geometryExpression: string | null;
}

/**
 * Builds the SQL that creates a table from a registered Parquet file and describes it.
 *
 * @param params - File, target table, kept columns and geometry expression.
 * @returns A SQL string that creates the table and finishes with `DESCRIBE`.
 */
export const LOAD_GEOPARQUET_QUERY = ({ fileName, tableName, workspace, keptColumns, geometryExpression }: LoadGeoparquetQueryParams) => {
  const qualifiedTableName = qualifySqlTable(workspace, tableName);
  const selectList = [
    ...keptColumns.map(quoteSqlIdentifier),
    ...(geometryExpression ? [`${geometryExpression} AS ${DEFAULT_GEO_COLUMN_NAME}`] : []),
  ];
  if (selectList.length === 0) throw new Error('The Parquet file has no columns to load.');
  return `
    CREATE TABLE ${qualifiedTableName} AS
      SELECT ${selectList.join(', ')}
      FROM read_parquet(${quoteSqlLiteral(fileName)});

    DESCRIBE ${qualifiedTableName};
  `;
};

/**
 * SQL expression that decodes a WKB column and transforms it to the workspace CRS.
 *
 * @param column - Source column holding WKB.
 * @param sourceCrs - CRS of the source geometry.
 * @param targetCrs - Workspace CRS.
 */
export const WKB_GEOMETRY_EXPRESSION = (column: string, sourceCrs: string, targetCrs: string) => `ST_Transform(
      ST_GeomFromWKB(${quoteSqlIdentifier(column)}),
      ${quoteSqlLiteral(sourceCrs)},
      ${quoteSqlLiteral(targetCrs)},
      always_xy := true
    )`;

/**
 * SQL expression that builds a point from longitude and latitude columns and transforms it to the workspace CRS.
 *
 * @param longColumn - Column holding longitude (or x).
 * @param latColumn - Column holding latitude (or y).
 * @param sourceCrs - CRS of the coordinates.
 * @param targetCrs - Workspace CRS.
 */
export const LAT_LNG_GEOMETRY_EXPRESSION = (longColumn: string, latColumn: string, sourceCrs: string, targetCrs: string) => `ST_Transform(
      ST_Point(CAST(${quoteSqlIdentifier(longColumn)} AS DOUBLE), CAST(${quoteSqlIdentifier(latColumn)} AS DOUBLE)),
      ${quoteSqlLiteral(sourceCrs)},
      ${quoteSqlLiteral(targetCrs)},
      always_xy := true
    )`;

/**
 * Reads the CRS of one GeoParquet geometry column as an `AUTHORITY:CODE` string.
 *
 * Follows the GeoParquet specification: an omitted `crs` means OGC:CRS84 (longitude and latitude, returned as
 * `EPSG:4326`, which DuckDB transforms with `always_xy`), and `crs: null` means the CRS is unknown.
 *
 * @param columnMetadata - The entry for the column under `columns` in the `geo` metadata.
 * @returns The CRS identifier, `null` when the metadata says the CRS is unknown, or `undefined` when a CRS is
 * given but has no identifier this function can read.
 * @example
 * crsFromGeoparquetColumn({ encoding: 'WKB' }); // 'EPSG:4326'
 * crsFromGeoparquetColumn({ encoding: 'WKB', crs: { id: { authority: 'EPSG', code: 2263 } } }); // 'EPSG:2263'
 */
export function crsFromGeoparquetColumn(columnMetadata: Record<string, unknown>): string | null | undefined {
  if (!('crs' in columnMetadata)) return 'EPSG:4326';
  const crs = columnMetadata.crs;
  if (crs === null) return null;
  if (typeof crs === 'string') return crs.trim() || undefined;
  if (typeof crs !== 'object') return undefined;
  const ids = (crs as { id?: unknown; ids?: unknown }).id ?? (crs as { ids?: unknown[] }).ids?.[0];
  if (!ids || typeof ids !== 'object') return undefined;
  const { authority, code } = ids as { authority?: unknown; code?: unknown };
  if (typeof authority !== 'string' || (typeof code !== 'string' && typeof code !== 'number')) return undefined;
  if (authority.toUpperCase() === 'OGC' && String(code).toUpperCase() === 'CRS84') return 'EPSG:4326';
  return `${authority}:${code}`;
}
