import { AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';

import type { FilteredRows, RowFilter } from './interfaces';
import type { Table } from '../../interfaces';
import { quoteSqlIdentifier, quoteSqlLiteral } from '../../utils';

/** A value as SQL of the column's type: a number as it is, anything else as text cast to the type. */
function valueSql(value: unknown, type: string, where: string): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${where}: ${value} is not a finite number.`);
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'string') return `CAST(${quoteSqlLiteral(value)} AS ${type})`;
  throw new Error(`${where}: ${JSON.stringify(value)} is neither a number nor text.`);
}

/** The SQL condition of the filters on `table`: every filter passes, and a row without a value fails. */
export function filterSql(table: Table, filters: readonly RowFilter[]): string {
  const conditions = filters.flatMap((filter, at) => {
    const where = `Filter ${at} of table ${table.name}`;
    const column = table.columns.find((c) => c.name === filter.column);
    if (!column) throw new Error(`${where}: column '${filter.column}' not found.`);
    if (column.type === 'GEOMETRY') throw new Error(`${where}: column '${filter.column}' is a geometry column.`);
    const quoted = quoteSqlIdentifier(filter.column);
    const parts: string[] = [];
    if (filter.min !== undefined) parts.push(`${quoted} >= ${valueSql(filter.min, column.type, where)}`);
    if (filter.max !== undefined) parts.push(`${quoted} <= ${valueSql(filter.max, column.type, where)}`);
    if (filter.oneOf !== undefined) {
      parts.push(filter.oneOf.length === 0 ? 'FALSE' : `${quoted} IN (${filter.oneOf.map((value) => valueSql(value, column.type, where)).join(', ')})`);
    }
    return parts;
  });
  return conditions.length === 0 ? 'TRUE' : `COALESCE(${conditions.join(' AND ')}, FALSE)`;
}

/** Evaluates filters on a table in DuckDB: which of its rows pass, without reading the rows. */
export class FilterRowsUseCase {
  constructor(private conn: AsyncDuckDBConnection) {}

  /**
   * @param table - Any table.
   * @param workspace - Workspace (schema) holding the table.
   * @param filters - The conditions, all of which a row must pass.
   * @returns For each row, in the table's row order, whether it passes.
   * @throws If a column is missing or is a geometry column, or a value is neither a number nor text.
   */
  async exec(table: Table, workspace: string, filters: readonly RowFilter[]): Promise<FilteredRows> {
    const qualified = `${quoteSqlIdentifier(workspace)}.${quoteSqlIdentifier(table.name)}`;
    const result = await this.conn.query(`SELECT (${filterSql(table, filters)})::BOOLEAN AS keep FROM ${qualified}`);
    const vector = result.getChild('keep')!;
    const keep = new Uint8Array(result.numRows);
    for (let row = 0; row < keep.length; row++) keep[row] = vector.get(row) ? 1 : 0;
    return { count: keep.length, keep };
  }
}
