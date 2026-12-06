import type {
  DefaultLatLngGeometryColumns,
  LatLngGeometryColumns,
  TabularGeometryColumns,
  TabularGeometryLayerType,
  WktGeometryColumns,
} from '../load-tabular';

/** Builds point geometry from the default `Latitude` and `Longitude` CSV columns. */
export type CsvDefaultLatLngGeometryColumns = DefaultLatLngGeometryColumns;

/** Builds point geometry from named latitude and longitude CSV columns. */
export type CsvLatLngGeometryColumns = LatLngGeometryColumns;

/** Builds geometry from one CSV column of WKT text. */
export type CsvWktGeometryColumns = WktGeometryColumns;

/** Ways to derive geometry while loading CSV. See `TabularGeometryColumns`. */
export type CsvGeometryColumns = TabularGeometryColumns;

/** Layer types that CSV rows can produce. */
export type CsvGeometryLayerType = TabularGeometryLayerType;

/**
 * Describes the inputs required to load CSV data into DuckDB.
 *
 * Callers can provide either a remote CSV file URL or an in-memory CSV matrix, with optional geometry creation rules.
 *
 * @example
 * const params: LoadCsvParams = {
 *   csvFileUrl: 'https://example.com/parcels.csv',
 *   outputTableName: 'parcels',
 *   geometryColumns: { wktColumnName: 'wkt' },
 *   sourceCrs: 'EPSG:4326',
 * };
 */
export interface LoadCsvParams {
  /** URL of the CSV file to fetch and load into DuckDB. */
  csvFileUrl?: string;
  /** In-memory CSV rows to serialize, including the header row as the first entry. */
  csvObject?: unknown[][];
  /** Name of the output table created inside the target workspace. */
  outputTableName: string;
  /** Field delimiter used by the CSV source. Defaults to `,` in the use case. */
  delimiter?: string;
  /** Optional geometry strategy used to create a spatial column while loading. */
  geometryColumns?: CsvGeometryColumns;
  /** CRS of the source coordinates or WKT. Defaults to `EPSG:4326`. */
  sourceCrs?: string;
  /** Optional workspace override used by higher-level callers when qualifying the table name. */
  workspace?: string;
}
