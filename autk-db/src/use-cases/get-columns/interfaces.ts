/** Options for {@link AutkDb.getColumns}. */
export interface GetColumnsOptions {
  /**
   * Columns to read, by name, in the order given. Numbers, timestamps and dates come back as a `Float64Array`
   * (timestamps and dates in milliseconds since the epoch), with `NaN` for a missing value; any other column comes
   * back as an array of strings, with `null` for a missing value.
   */
  columns: string[];
}

/** Columns of a table, row `i` of every array being the table's row `i`. */
export interface TableColumns {
  /** Number of rows. */
  count: number;
  /** The columns asked for, by name. */
  columns: Record<string, Float64Array | Array<string | null>>;
}
