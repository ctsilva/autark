import type {
  DefaultLatLngGeometryColumns,
  LatLngGeometryColumns,
  TabularGeometryColumns,
  TabularGeometryLayerType,
  WktGeometryColumns,
} from '../load-tabular';

/** Builds point geometry from the default `Latitude` and `Longitude` JSON columns. */
export type JsonDefaultLatLngGeometryColumns = DefaultLatLngGeometryColumns;

/** Builds point geometry from named latitude and longitude JSON columns. */
export type JsonLatLngGeometryColumns = LatLngGeometryColumns;

/** Builds geometry from one JSON column of WKT text. */
export type JsonWktGeometryColumns = WktGeometryColumns;

/** Ways to derive geometry while loading JSON. See `TabularGeometryColumns`. */
export type JsonGeometryColumns = TabularGeometryColumns;

/** Layer types that JSON rows can produce. */
export type JsonGeometryLayerType = TabularGeometryLayerType;

/**
 * Describes the inputs required to load JSON data into DuckDB.
 *
 * Provide either `jsonFileUrl` or `jsonObject` — not both. The `geometryColumns` field is optional and controls spatial column creation.
 *
 * @example
 * const params: LoadJsonParams = { jsonFileUrl: 'data.json', outputTableName: 'my_table' };
 * const paramsGeo: LoadJsonParams = { jsonObject: data, outputTableName: 'geo_table', geometryColumns: true };
 */
export interface LoadJsonParams {
  /** URL of the JSON file to fetch and load into DuckDB. */
  jsonFileUrl?: string;
  /** In-memory JSON array to serialize and load. */
  jsonObject?: unknown[];
  /** Name of the output table created inside the target workspace. */
  outputTableName: string;
  /** Optional geometry strategy used to create a spatial column while loading. */
  geometryColumns?: JsonGeometryColumns;
  /** CRS of the source coordinates or WKT. Defaults to `EPSG:4326`. */
  sourceCrs?: string;
  /** Optional workspace override used by higher-level callers when qualifying the table name. */
  workspace?: string;
}
