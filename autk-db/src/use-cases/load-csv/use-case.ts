import { AsyncDuckDB, AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';

import { LoadCsvParams } from './interfaces';
import { CsvTable } from '../../interfaces';
import { quoteSqlLiteral } from '../../utils';
import { DEFAULT_WORKSPACE_NAME, DEFAULT_SOURCE_CRS, DEFAULT_WORKSPACE_CRS } from '../../consts';
import { fetchTabularText, loadTabularText, requireOneTabularSource } from '../load-tabular';
import type { TabularFormat } from '../load-tabular';

/**
 * Builds the DuckDB format description for CSV with the given delimiter.
 *
 * @param delimiter Field delimiter.
 * @returns A format that reads the file with `READ_CSV`, a header row and type detection.
 */
export function csvFormat(delimiter: string): TabularFormat {
  return {
    label: 'CSV',
    extension: 'csv',
    readExpression: path => `READ_CSV(
          ${quoteSqlLiteral(path)},
          delim=${quoteSqlLiteral(delimiter)},
          HEADER=TRUE,
          AUTO_DETECT=TRUE
      )`,
  };
}

/**
 * Loads CSV content into DuckDB and optionally materializes a geometry column.
 *
 * The content comes from a URL or an in-memory matrix. The loading itself,
 * including geometry from latitude/longitude or WKT columns, is shared with the
 * JSON loader in `load-tabular.ts`.
 *
 * @example
 * const useCase = new LoadCsvUseCase(db, conn);
 * const table = await useCase.exec({
 *   csvFileUrl: 'https://example.com/cities.csv',
 *   outputTableName: 'cities',
 *   geometryColumns: true,
 * });
 * console.log(table.type); // 'points'
 */
export class LoadCsvUseCase {
  /**
   * @param db DuckDB instance that holds the temporary CSV file.
   * @param conn Connection that runs the generated SQL.
   */
  constructor(private db: AsyncDuckDB, private conn: AsyncDuckDBConnection) {}

  /**
   * Loads a CSV source into a workspace table.
   *
   * Exactly one of `csvFileUrl` or `csvObject` must be provided.
   *
   * @param params CSV source, output table and optional geometry strategy.
   * @returns Metadata of the created table, with its layer type when it has geometry.
   * @throws If neither or both sources are given, the fetch fails, a geometry column name is empty,
   * a row gets no geometry, WKT types cannot be inferred, or DuckDB rejects the data.
   */
  async exec({ csvFileUrl, csvObject, outputTableName, geometryColumns, delimiter = ',', workspace = DEFAULT_WORKSPACE_NAME, sourceCrs = DEFAULT_SOURCE_CRS, workspaceCrs = DEFAULT_WORKSPACE_CRS }: LoadCsvParams & { workspaceCrs?: string }): Promise<CsvTable> {
    requireOneTabularSource(csvFileUrl, csvObject, ['csvFileUrl', 'csvObject']);
    const text = csvFileUrl ? await fetchTabularText(csvFileUrl) : buildCsvString(csvObject!, delimiter);
    const { columns, type } = await loadTabularText(this.db, this.conn, csvFormat(delimiter), {
      text, outputTableName, geometryColumns, sourceCrs, workspaceCrs, workspace,
    });
    return { source: 'csv', name: outputTableName, columns, type };
  }
}

/**
 * Serializes an in-memory matrix, header row first, as CSV.
 *
 * Every cell is quoted, with inner quotes doubled, so DuckDB parses the
 * content the same way whatever the values contain.
 *
 * @param rows Rows to serialize, including the header row.
 * @param delimiter Field delimiter.
 * @returns CSV text.
 * @example
 * buildCsvString([['name'], ['"quoted"']], ','); // '"name"\n"""quoted"""'
 */
function buildCsvString(rows: unknown[][], delimiter: string): string {
  return rows
    .map(row => row.map(value => `"${String(value ?? '').replace(/"/g, '""')}"`).join(delimiter))
    .join('\n');
}
