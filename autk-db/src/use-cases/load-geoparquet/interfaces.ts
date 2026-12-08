import type { LayerType } from '@urban-toolkit/autk-core';

/**
 * Describes how to build point geometry from longitude and latitude columns of a plain Parquet file.
 *
 * Only used when the file carries no GeoParquet `geo` metadata.
 *
 * @example
 * const geometryColumns: GeoparquetLatLngGeometryColumns = { latColumnName: 'lat', longColumnName: 'lon' };
 */
export interface GeoparquetLatLngGeometryColumns {
  /** Name of the column that stores latitude values. */
  latColumnName: string;
  /** Name of the column that stores longitude values. */
  longColumnName: string;
}

/**
 * Describes the inputs required to load a GeoParquet (or plain Parquet) file into DuckDB.
 *
 * Exactly one of `geoparquetFileUrl` or `geoparquetBuffer` must be provided.
 *
 * Geometry is taken from the file's GeoParquet `geo` metadata: its primary column (or `geometryColumn`),
 * decoded from WKB and transformed from the CRS the metadata declares (or `sourceCrs`) to the workspace CRS.
 * A file without `geo` metadata loads as a plain table unless `geometryColumn` (WKB) or `geometryColumns`
 * (longitude and latitude) says where its geometry is.
 *
 * @example
 * const params: LoadGeoparquetParams = {
 *   geoparquetFileUrl: '/data/frames.parquet',
 *   outputTableName: 'frames',
 *   columns: ['frame_id', 'heading_deg', 'captured_at'],
 * };
 */
export interface LoadGeoparquetParams {
  /** URL of the Parquet file to fetch. */
  geoparquetFileUrl?: string;
  /**
   * Parquet file contents. The bytes are copied before they are handed to DuckDB, so the caller's buffer stays usable.
   */
  geoparquetBuffer?: Uint8Array | ArrayBuffer;
  /** Name of the output table created inside the target workspace. */
  outputTableName: string;
  /**
   * Geometry column to use. Defaults to the `primary_column` of the GeoParquet metadata. For a file without
   * GeoParquet metadata, names a column of WKB geometries.
   */
  geometryColumn?: string;
  /** Point geometry from longitude and latitude columns, for a file without GeoParquet metadata. */
  geometryColumns?: GeoparquetLatLngGeometryColumns;
  /**
   * CRS of the source geometry, such as `EPSG:2263`. Overrides the CRS in the GeoParquet metadata. Required when the
   * metadata states the CRS as unknown (`null`) or gives one without an identifier. Defaults to the CRS in the metadata,
   * else `EPSG:4326`.
   */
  sourceCrs?: string;
  /**
   * Non-geometry columns to keep, in order. Defaults to all of them. Other geometry columns and GeoParquet bounding-box
   * covering columns are never kept.
   */
  columns?: string[];
  /** Optional workspace override used by higher-level callers when qualifying the table name. */
  workspace?: string;
}

/**
 * Vector layer families a GeoParquet import can produce.
 *
 * @example
 * const layerType: GeoparquetGeometryLayerType = 'points';
 */
export type GeoparquetGeometryLayerType = Extract<LayerType, 'points' | 'polylines' | 'polygons'>;
