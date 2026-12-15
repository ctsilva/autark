/**
 * A condition on one column of a table, for {@link AutkDb.filterRows}. A row passes when its value is at least `min`,
 * at most `max`, and one of `oneOf`, of those given; a row without a value fails. A number compares as a number, and
 * text is read as the column's type, so a time column takes ISO 8601 text, such as `'2019-06-01T00:00:00Z'`.
 */
export interface RowFilter {
  /** The column, by name. */
  column: string;
  /** The lowest value that passes. */
  min?: number | string;
  /** The highest value that passes. */
  max?: number | string;
  /** The values that pass; none passes when it is empty. */
  oneOf?: Array<number | string | boolean>;
}

/** Which rows of a table pass a filter, row `i` being the table's row `i`. */
export interface FilteredRows {
  /** Number of rows. */
  count: number;
  /** 1 for each row that passes, 0 for each that does not. */
  keep: Uint8Array;
}
