import type { Pool } from 'pg';
import { executeSafe } from '../db/safe-sql.js';

interface HypotheticalIndex {
  table: string;
  columns: string[];
  type?: 'btree' | 'hash' | 'gin' | 'gist' | 'brin';
  schema?: string;
}

async function hasHypoPg(pool: Pool): Promise<boolean> {
  try {
    const { rows } = await executeSafe(
      pool,
      `SELECT 1 FROM pg_extension WHERE extname = 'hypopg' LIMIT 1`,
    );
    return rows.length > 0;
  } catch {
    return false;
  }
}

export async function explainQuery(
  pool: Pool,
  sql: string,
  analyze = false,
  hypotheticalIndexes: HypotheticalIndex[] = [],
): Promise<string> {
  const useHypoPg = hypotheticalIndexes.length > 0;

  if (useHypoPg && !(await hasHypoPg(pool))) {
    return JSON.stringify({
      warning: 'hypopg extension not installed — running EXPLAIN without hypothetical indexes. ' +
               'Install with: CREATE EXTENSION hypopg;',
      advice: 'EXPLAIN without hypothetical indexes shown below.',
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET TRANSACTION READ ONLY');
    await client.query('SET LOCAL statement_timeout = 30000');

    // Create hypothetical indexes inside the transaction
    const createdIndexes: string[] = [];
    if (useHypoPg) {
      for (const idx of hypotheticalIndexes) {
        const schema = idx.schema ?? 'public';
        const cols = idx.columns.join(', ');
        const idxType = idx.type ?? 'btree';
        const { rows } = await client.query(
          `SELECT * FROM hypopg_create_index(
            'CREATE INDEX ON ${schema}.${idx.table} USING ${idxType} (${cols})'
          )`,
        );
        createdIndexes.push(rows[0]?.indexname ?? '?');
      }
    }

    const keyword = analyze ? 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)' : 'EXPLAIN (FORMAT JSON)';
    const { rows } = await client.query(`${keyword} ${sql}`);
    const plan = rows[0]['QUERY PLAN'];

    if (useHypoPg) {
      await client.query('SELECT hypopg_reset()');
    }

    await client.query('ROLLBACK');

    return JSON.stringify({
      hypothetical_indexes_created: createdIndexes,
      plan,
    }, null, 2);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}
