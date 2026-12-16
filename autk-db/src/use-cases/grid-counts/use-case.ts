import { AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';

import type { GridCounts, GridCountsOptions } from './interfaces';
import type { Table } from '../../interfaces';
import { quoteSqlIdentifier } from '../../utils';
import { filterSql } from '../filter-rows/use-case';

/** Counts the points of a table per square cell of a grid in DuckDB, without reading the points. */
export class GridCountsUseCase {
  constructor(private conn: AsyncDuckDBConnection) {}

  /**
   * @param table - A points table.
   * @param workspace - Workspace (schema) holding the table.
   * @param options - The cell size, and the filters a row must pass.
   * @returns The cells that hold points, with their counts.
   * @throws If the table is not a points layer, the cell size is not a positive number, or a filter is refused.
   */
  async exec(table: Table, workspace: string, options: GridCountsOptions): Promise<GridCounts> {
    if (!('type' in table) || table.type !== 'points') throw new Error(`Table ${table.name} is not a points layer.`);
    const { cellSize } = options;
    if (!(typeof cellSize === 'number' && Number.isFinite(cellSize) && cellSize > 0))
      throw new Error(`Grid of table ${table.name}: the cell size must be a positive number, not ${JSON.stringify(cellSize)}.`);
    const qualified = `${quoteSqlIdentifier(workspace)}.${quoteSqlIdentifier(table.name)}`;
    const result = await this.conn.query(`
      SELECT floor(ST_X(geometry) / ${cellSize})::DOUBLE AS ix, floor(ST_Y(geometry) / ${cellSize})::DOUBLE AS iy,
        count(*)::DOUBLE AS n
      FROM ${qualified}
      WHERE geometry IS NOT NULL AND NOT ST_IsEmpty(geometry) AND (${filterSql(table, options.filters ?? [])})
      GROUP BY 1, 2`);
    const cells = result.numRows;
    const ix = new Float64Array(cells), iy = new Float64Array(cells), counts = new Float64Array(cells);
    const cx = result.getChild('ix')!, cy = result.getChild('iy')!, cn = result.getChild('n')!;
    let total = 0;
    for (let cell = 0; cell < cells; cell++) {
      ix[cell] = Number(cx.get(cell));
      iy[cell] = Number(cy.get(cell));
      counts[cell] = Number(cn.get(cell));
      total += counts[cell];
    }
    return { cellSize, cells, ix, iy, counts, total };
  }
}
