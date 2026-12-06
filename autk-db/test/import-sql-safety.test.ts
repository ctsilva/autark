import { describe, expect, it } from 'vitest';
import { loadTabularQuery } from '../src/use-cases/load-tabular';
import type { ResolvedGeometryColumns, TabularFormat } from '../src/use-cases/load-tabular';
import { csvFormat } from '../src/use-cases/load-csv/use-case';
import { JSON_FORMAT } from '../src/use-cases/load-json/use-case';

const input = { workspace: 'work"space', tableName: 'table;DROP TABLE x;--', sourceCrs: "crs'); DROP TABLE x;--", targetCrs: "target'crs" };
const latLng: ResolvedGeometryColumns = { mode: 'lat-lng', latColumnName: 'lat"name', longColumnName: 'long;DROP TABLE x;--' };
const wkt: ResolvedGeometryColumns = { mode: 'wkt', wktColumnName: 'shape"name' };
const query = (format: TabularFormat, path: string, geometry: ResolvedGeometryColumns | null) =>
  loadTabularQuery({ ...input, readExpression: format.readExpression(path), geometry });

describe('CSV and JSON query construction', () => {
  it('quotes identifiers and SQL literals for plain imports', () => {
    expect(query(csvFormat("'"), "file'name.csv", null)).toContain(`"work""space"."table;DROP TABLE x;--"`);
    expect(query(csvFormat("'"), "file'name.csv", null)).toContain("'file''name.csv'");
    expect(query(csvFormat("'"), 'file.csv', null)).toContain("delim=''''");
    expect(query(JSON_FORMAT, "file'name.json", null)).toContain("'file''name.json'");
  });
  it('quotes geometry columns and source/target CRS for spatial imports', () => {
    for (const format of [csvFormat(','), JSON_FORMAT]) {
      const coordinates = query(format, 'f', latLng);
      expect(coordinates).toContain('CAST("long;DROP TABLE x;--" AS DOUBLE)');
      expect(coordinates).toContain('CAST("lat""name" AS DOUBLE)');
      expect(coordinates).toContain("'crs''); DROP TABLE x;--'");
      expect(coordinates).toContain("'target''crs'");
      expect(query(format, 'f', wkt)).toContain('CAST("shape""name" AS VARCHAR)');
    }
  });
});
