import type { RowFilter } from '../filter-rows/interfaces';

/** What {@link AutkDb.gridCounts} counts: the cells, and the rows that count. */
export interface GridCountsOptions {
  /** The side of a square cell, in the units of the workspace's CRS; cells are aligned on its origin. */
  cellSize: number;
  /** Conditions a row must pass to count, as {@link AutkDb.filterRows} takes them. */
  filters?: RowFilter[];
}

/** The points of a table counted per square cell of a grid, one entry per cell that holds any. */
export interface GridCounts {
  /** The side of a cell, as asked. */
  cellSize: number;
  /** Number of cells holding points. */
  cells: number;
  /** Each cell's column: it spans `ix * cellSize` to `(ix + 1) * cellSize` along x. */
  ix: Float64Array;
  /** Each cell's row: it spans `iy * cellSize` to `(iy + 1) * cellSize` along y. */
  iy: Float64Array;
  /** The points in each cell. */
  counts: Float64Array;
  /** The points counted, in every cell. */
  total: number;
}
