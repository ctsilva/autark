import { describe, expect, it } from 'vitest';

import { withTransaction } from '../src/utils';

function recorder() {
  const statements: string[] = [];
  return { statements, conn: { query: async (sql: string) => { statements.push(sql); } } };
}

describe('withTransaction', () => {
  it('commits and returns the result of successful work', async () => {
    const { statements, conn } = recorder();
    await expect(withTransaction(conn, async () => 7)).resolves.toBe(7);
    expect(statements).toEqual(['BEGIN TRANSACTION', 'COMMIT']);
  });

  it('rolls back, restores state and rethrows when the work fails', async () => {
    const { statements, conn } = recorder();
    let restored = false;
    await expect(withTransaction(conn, async () => { throw new Error('boom'); }, {
      onRollback: () => { restored = true; },
    })).rejects.toThrow('boom');
    expect(statements).toEqual(['BEGIN TRANSACTION', 'ROLLBACK']);
    expect(restored).toBe(true);
  });

  it('restores state and preserves the commit error when rollback also fails', async () => {
    const commitError = new Error('Commit failed');
    const statements: string[] = [];
    const conn = {
      async query(sql: string) {
        statements.push(sql);
        if (sql === 'COMMIT') throw commitError;
        if (sql === 'ROLLBACK') throw new Error('No transaction is active');
      },
    };
    let restored = false;
    await expect(withTransaction(conn, async () => {}, {
      onRollback: () => { restored = true; },
    })).rejects.toBe(commitError);
    expect(statements).toEqual(['BEGIN TRANSACTION', 'COMMIT', 'ROLLBACK']);
    expect(restored).toBe(true);
  });

  it('runs the work directly when disabled', async () => {
    const { statements, conn } = recorder();
    await expect(withTransaction(conn, async () => 'done', { enabled: false })).resolves.toBe('done');
    expect(statements).toEqual([]);
  });
});
