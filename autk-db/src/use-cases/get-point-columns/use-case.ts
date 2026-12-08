import { AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';

import type { GetPointColumnsOptions, PointColumns } from './interfaces';
import type { Table } from '../../interfaces';
import { quoteSqlIdentifier } from '../../utils';

/** Column types read as numbers. */
const NUMERIC_TYPE = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|REAL|DOUBLE|DECIMAL.*|INT\d*|FLOAT\d*)$/i;
/** Column types read as milliseconds since the epoch. */
const TIME_TYPE = /^(TIMESTAMP.*|DATE)$/i;

/** The SQL that reads a column as a double, NaN when it has no value, or as text. */
function columnExpression(name: string, type: string, alias: string): { sql: string; numeric: boolean } {
  const column = quoteSqlIdentifier(name);
  if (NUMERIC_TYPE.test(type)) return { sql: `COALESCE(CAST(${column} AS DOUBLE), 'NaN'::DOUBLE) AS ${alias}`, numeric: true };
  if (TIME_TYPE.test(type)) return { sql: `COALESCE(CAST(epoch_ms(${column}) AS DOUBLE), 'NaN'::DOUBLE) AS ${alias}`, numeric: true };
  return { sql: `CAST(${column} AS VARCHAR) AS ${alias}`, numeric: false };
}

/**
 * Reads a points layer as typed arrays, for a map that draws many points: DuckDB hands the columns over as Arrow
 * buffers, so no GeoJSON is built or parsed.
 */
export class GetPointColumnsUseCase {
  constructor(private conn: AsyncDuckDBConnection) {}

  /**
   * @param table - A points layer table.
   * @param workspace - Workspace (schema) holding the table.
   * @param options - The attribute columns to read.
   * @returns The positions and columns, in the table's row order.
   * @throws If the table is not a points layer, a row holds several points, or a column is missing or is the geometry.
   */
  async exec(table: Table, workspace: string, options: GetPointColumnsOptions = {}): Promise<PointColumns> {
    if (table.type !== 'points') {
      throw new Error(`Table ${table.name} is a ${table.type ?? 'non-layer'} table; getPointColumns reads points layers only.`);
    }
    const qualified = `${quoteSqlIdentifier(workspace)}.${quoteSqlIdentifier(table.name)}`;

    const multi = await this.conn.query(`SELECT count(*)::INTEGER AS n FROM ${qualified}
      WHERE geometry IS NOT NULL AND ST_GeometryType(geometry) <> 'POINT'`);
    const multiCount = Number(multi.toArray()[0]?.n ?? 0);
    if (multiCount > 0) {
      throw new Error(`Table ${table.name} has ${multiCount} row(s) that are not single points; read it with getLayer.`);
    }

    const names = options.columns ?? [];
    const reads = names.map((name, i) => {
      const column = table.columns.find((c) => c.name === name);
      if (!column) throw new Error(`Column '${name}' not found in table ${table.name}.`);
      if (column.type === 'GEOMETRY') throw new Error(`Column '${name}' of table ${table.name} is a geometry column.`);
      return { name, ...columnExpression(name, column.type, `c${i}`) };
    });

    const point = `geometry IS NOT NULL AND NOT ST_IsEmpty(geometry)`;
    const result = await this.conn.query(`SELECT
        CASE WHEN ${point} THEN ST_X(geometry) ELSE 'NaN'::DOUBLE END AS __x,
        CASE WHEN ${point} THEN ST_Y(geometry) ELSE 'NaN'::DOUBLE END AS __y
        ${reads.map((r) => `, ${r.sql}`).join('')}
      FROM ${qualified}`);

    const count = result.numRows;
    const xs = result.getChild('__x')?.toArray() as Float64Array;
    const ys = result.getChild('__y')?.toArray() as Float64Array;
    const positions = new Float64Array(count * 2);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < count; i++) {
      const x = xs[i], y = ys[i];
      positions[2 * i] = x;
      positions[2 * i + 1] = y;
      if (Number.isNaN(x) || Number.isNaN(y)) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }

    const columns: PointColumns['columns'] = {};
    reads.forEach((read, i) => {
      const vector = result.getChild(`c${i}`)!;
      columns[read.name] = read.numeric
        ? Float64Array.from(vector.toArray() as Float64Array)
        : Array.from({ length: count }, (_, row) => vector.get(row) as string | null);
    });

    return minX <= maxX ? { count, positions, columns, bbox: [minX, minY, maxX, maxY] } : { count, positions, columns };
  }
}
