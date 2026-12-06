import { AsyncDuckDB, AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';

import { LoadJsonParams } from './interfaces';
import { JsonTable } from '../../interfaces';
import { quoteSqlLiteral } from '../../utils';
import { DEFAULT_WORKSPACE_NAME, DEFAULT_SOURCE_CRS, DEFAULT_WORKSPACE_CRS } from '../../consts';
import { fetchTabularText, loadTabularText, requireOneTabularSource } from '../load-tabular';
import type { TabularFormat } from '../load-tabular';

/** DuckDB format description for JSON: `read_json_auto` infers the schema. */
export const JSON_FORMAT: TabularFormat = {
  label: 'JSON',
  extension: 'json',
  readExpression: path => `read_json_auto(${quoteSqlLiteral(path)})`,
};

/**
 * Loads JSON data into a DuckDB table, optionally creating a geometry column.
 *
 * The data comes from a URL or an in-memory array. The loading itself,
 * including geometry from latitude/longitude or WKT fields, is shared with the
 * CSV loader in `load-tabular.ts`.
 *
 * @example
 * const useCase = new LoadJsonUseCase(db, conn);
 * const table = await useCase.exec({ jsonObject: data, outputTableName: 'stops', geometryColumns: true });
 * console.log(table.type); // 'points'
 */
export class LoadJsonUseCase {
  /**
   * @param db DuckDB instance that holds the temporary JSON file.
   * @param conn Connection that runs the generated SQL.
   */
  constructor(private db: AsyncDuckDB, private conn: AsyncDuckDBConnection) {}

  /**
   * Loads a JSON source into a workspace table.
   *
   * Exactly one of `jsonFileUrl` or `jsonObject` must be provided.
   *
   * @param params JSON source, output table and optional geometry strategy.
   * @returns Metadata of the created table, with its layer type when it has geometry.
   * @throws If neither or both sources are given, the fetch fails, a geometry column name is empty,
   * a row gets no geometry, WKT types cannot be inferred, or DuckDB rejects the data.
   */
  async exec({ jsonFileUrl, jsonObject, outputTableName, geometryColumns, workspace = DEFAULT_WORKSPACE_NAME, sourceCrs = DEFAULT_SOURCE_CRS, workspaceCrs = DEFAULT_WORKSPACE_CRS }: LoadJsonParams & { workspaceCrs?: string }): Promise<JsonTable> {
    requireOneTabularSource(jsonFileUrl, jsonObject, ['jsonFileUrl', 'jsonObject']);
    const text = jsonFileUrl ? await fetchTabularText(jsonFileUrl) : JSON.stringify(jsonObject);
    const { columns, type } = await loadTabularText(this.db, this.conn, JSON_FORMAT, {
      text, outputTableName, geometryColumns, sourceCrs, workspaceCrs, workspace,
    });
    return { source: 'json', name: outputTableName, columns, type };
  }
}
