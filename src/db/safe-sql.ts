import type { QueryResult, QueryResultRow } from 'pg';
import type { Pool } from 'pg';

const ALLOWED_FIRST_WORDS = new Set([
  'SELECT', 'EXPLAIN', 'SHOW', 'WITH', 'TABLE', 'VALUES',
]);

export function getStatementType(sql: string): string {
  const stripped = sql
    .replace(/\/\*[\s\S]*?\*\//g, '')   // remove block comments
    .replace(/--[^\n]*/g, '')            // remove line comments
    .trim();
  return (stripped.split(/\s+/)[0] ?? '').toUpperCase();
}

export function validateReadOnly(sql: string): void {
  const stmtType = getStatementType(sql);
  if (!ALLOWED_FIRST_WORDS.has(stmtType)) {
    throw new Error(
      `"${stmtType}" statements are not permitted in restricted mode. ` +
      `Only SELECT, EXPLAIN, SHOW, and WITH queries are allowed.`,
    );
  }
}

/**
 * Execute in a read-only transaction with a statement timeout.
 * Credentials never touch this function — the caller provides a pool reference.
 */
export async function executeSafe(
  pool: Pool,
  sql: string,
  params: unknown[] = [],
  timeoutMs = 30_000,
): Promise<QueryResult<QueryResultRow>> {
  validateReadOnly(sql);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET TRANSACTION READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
    const result = await client.query(sql, params);
    await client.query('ROLLBACK');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

export async function executeUnrestricted(
  pool: Pool,
  sql: string,
  params: unknown[] = [],
): Promise<QueryResult<QueryResultRow>> {
  return pool.query(sql, params);
}
