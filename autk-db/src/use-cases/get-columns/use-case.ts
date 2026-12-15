import { AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';

import type { GetColumnsOptions, TableColumns } from './interfaces';
import type { Table } from '../../interfaces';
import { quoteSqlIdentifier } from '../../utils';
import { columnReads, columnsOf } from './read';

/**
 * Reads columns of a table as typed arrays, for a plot or a panel that needs a few columns of many rows: DuckDB hands
 * them over as Arrow buffers, so no geometry is read and no GeoJSON is built.
 */
export class GetColumnsUseCase {
  constructor(private conn: AsyncDuckDBConnection) {}

  /**
   * @param table - Any table, with or without a geometry.
   * @param workspace - Workspace (schema) holding the table.
   * @param options - The columns to read.
   * @returns The columns, in the table's row order.
   * @throws If a column is missing or is a geometry column.
   */
  async exec(table: Table, workspace: string, options: GetColumnsOptions): Promise<TableColumns> {
    const qualified = `${quoteSqlIdentifier(workspace)}.${quoteSqlIdentifier(table.name)}`;
    const reads = columnReads(table, options.columns);
    // A query needs a column: with none asked for, the count alone.
    const select = reads.length > 0 ? reads.map((r) => r.sql).join(', ') : '1 AS __row';
    const result = await this.conn.query(`SELECT ${select} FROM ${qualified}`);
    return { count: result.numRows, columns: columnsOf(result, reads) };
  }
}
