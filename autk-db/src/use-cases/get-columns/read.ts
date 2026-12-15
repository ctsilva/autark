import type { Table as ArrowTable } from 'apache-arrow';

import type { Table } from '../../interfaces';
import { quoteSqlIdentifier } from '../../utils';
import type { TableColumns } from './interfaces';

/** Column types read as numbers. */
const NUMERIC_TYPE = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|REAL|DOUBLE|DECIMAL.*|INT\d*|FLOAT\d*)$/i;
/** Column types read as milliseconds since the epoch. */
const TIME_TYPE = /^(TIMESTAMP.*|DATE)$/i;

/** How one column is read: the SQL that selects it under the alias `c<i>`, and whether it comes back as numbers. */
export interface ColumnRead {
  name: string;
  sql: string;
  numeric: boolean;
}

/**
 * The reads of the columns `names` of `table`: a number as a double, `NaN` when it has no value, a time as
 * milliseconds since the epoch, anything else as text.
 * @throws If a column is missing or is a geometry column.
 */
export function columnReads(table: Table, names: readonly string[]): ColumnRead[] {
  return names.map((name, i) => {
    const column = table.columns.find((c) => c.name === name);
    if (!column) throw new Error(`Column '${name}' not found in table ${table.name}.`);
    if (column.type === 'GEOMETRY') throw new Error(`Column '${name}' of table ${table.name} is a geometry column.`);
    const quoted = quoteSqlIdentifier(name);
    const alias = `c${i}`;
    if (NUMERIC_TYPE.test(column.type))
      return { name, sql: `COALESCE(CAST(${quoted} AS DOUBLE), 'NaN'::DOUBLE) AS ${alias}`, numeric: true };
    if (TIME_TYPE.test(column.type))
      return { name, sql: `COALESCE(CAST(epoch_ms(${quoted}) AS DOUBLE), 'NaN'::DOUBLE) AS ${alias}`, numeric: true };
    return { name, sql: `CAST(${quoted} AS VARCHAR) AS ${alias}`, numeric: false };
  });
}

/** The columns `reads` selected, out of the Arrow result of a query. */
export function columnsOf(result: ArrowTable, reads: readonly ColumnRead[]): TableColumns['columns'] {
  const count = result.numRows;
  const columns: TableColumns['columns'] = {};
  reads.forEach((read, i) => {
    const vector = result.getChild(`c${i}`)!;
    columns[read.name] = read.numeric
      ? Float64Array.from(vector.toArray() as Float64Array)
      : Array.from({ length: count }, (_, row) => vector.get(row) as string | null);
  });
  return columns;
}
