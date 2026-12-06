import type { AsyncDuckDB } from '@duckdb/duckdb-wasm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const engines = vi.hoisted(() => [] as AsyncDuckDB[]);
vi.mock('../src/duckdb', () => ({ loadDb: async () => {
  const { loadDb } = await import('../src/duckdb-node');
  const engine = await loadDb(); engines.push(engine); return engine;
} }));
import { AutkDb } from '../src/db';

// The CSV and JSON loaders share one implementation; the same rows must give the same table.
let db: AutkDb;
let serial = 0;
beforeAll(async () => {
  vi.stubGlobal('self', globalThis);
  db = new AutkDb(); await db.init();
}, 120_000);
beforeEach(async () => { await db.setWorkspace(`tabular_${++serial}`, { crs: 'EPSG:4326', precisionGrid: 1e-10 }); });
afterAll(async () => { await (db as any).conn?.close(); for (const engine of engines) await engine.terminate(); vi.unstubAllGlobals(); });

const records = [
  { name: 'a', Latitude: 1, Longitude: 2, shape: 'LINESTRING (0 0, 1 1)' },
  { name: 'b', Latitude: 3, Longitude: 4, shape: 'LINESTRING (1 1, 2 0)' },
];
const matrix = [Object.keys(records[0]), ...records.map(record => Object.values(record))];

async function coordinates(table: string): Promise<unknown[]> {
  const layer = await db.getLayer(table);
  return layer.features.map(feature => [feature.properties?.name, feature.geometry]);
}

describe('CSV and JSON loading', () => {
  it('build the same point layer from latitude and longitude columns', async () => {
    const csv = await db.loadCsv({ outputTableName: 'csv_points', csvObject: matrix, geometryColumns: true });
    const json = await db.loadJson({ outputTableName: 'json_points', jsonObject: records, geometryColumns: true });
    expect([csv.type, json.type]).toEqual(['points', 'points']);
    expect(await coordinates('csv_points')).toEqual(await coordinates('json_points'));
    expect((await coordinates('csv_points'))[0]).toEqual(['a', { type: 'Point', coordinates: [2, 1] }]);
  });

  it('build the same line layer from a WKT column', async () => {
    const csv = await db.loadCsv({ outputTableName: 'csv_lines', csvObject: matrix, geometryColumns: { wktColumnName: 'shape' } });
    const json = await db.loadJson({ outputTableName: 'json_lines', jsonObject: records, geometryColumns: { wktColumnName: 'shape' } });
    expect([csv.type, json.type]).toEqual(['polylines', 'polylines']);
    expect(await coordinates('csv_lines')).toEqual(await coordinates('json_lines'));
  });

  it('name the format and the columns when geometry cannot be built, and leave no table behind', async () => {
    const mixed = [...records, { name: 'c', Latitude: 0, Longitude: 0, shape: 'POINT (0 0)' }];
    await expect(db.loadJson({ outputTableName: 'mixed', jsonObject: mixed, geometryColumns: { wktColumnName: 'shape' } }))
      .rejects.toThrow("Failed to load JSON geometry from WKT column 'shape': WKT column 'shape' contains mixed geometry families");
    await expect(db.loadCsv({ outputTableName: 'blank', csvObject: matrix, geometryColumns: { wktColumnName: ' ' } }))
      .rejects.toThrow('wktColumnName must be provided when using CSV WKT geometry columns.');
    expect(db.getTablesMetadata().map(table => table.name)).not.toContain('mixed');
  });
});
