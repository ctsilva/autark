/** Options for {@link AutkDb.getPointColumns}. */
export interface GetPointColumnsOptions {
  /**
   * Attribute columns to read, by name, in the order given. Numbers, timestamps and dates come back as a
   * `Float64Array` (timestamps and dates in milliseconds since the epoch), with `NaN` for a missing value; any other
   * column comes back as an array of strings, with `null` for a missing value. No attribute is read when omitted.
   */
  columns?: string[];
}

/** A points layer read as columns, row `i` of every array being the table's row `i`. */
export interface PointColumns {
  /** Number of rows. */
  count: number;
  /** `x0, y0, x1, y1, ...` in the workspace CRS; `NaN, NaN` for a row without a point. */
  positions: Float64Array;
  /** The attribute columns asked for, by name. */
  columns: Record<string, Float64Array | Array<string | null>>;
  /** `[minX, minY, maxX, maxY]` of the positions, in the workspace CRS; absent when no row has a point. */
  bbox?: [number, number, number, number];
}
