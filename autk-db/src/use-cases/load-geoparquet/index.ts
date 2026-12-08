/**
 * Loads GeoParquet and plain Parquet files into DuckDB as tables or spatial layers.
 *
 * @module load-geoparquet
 */
export * from './use-case';
export { crsFromGeoparquetColumn } from './queries';
export type {
  GeoparquetLatLngGeometryColumns,
  GeoparquetGeometryLayerType,
  LoadGeoparquetParams,
} from './interfaces';
