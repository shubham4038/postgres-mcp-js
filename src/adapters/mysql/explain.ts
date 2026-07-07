// ─── MySQL — EXPLAIN ──────────────────────────────────────────────────────────
import type { Pool } from 'mysql2/promise';

export async function explainQuery(pool: Pool, sql: string, analyze: boolean): Promise<string> {
  // MySQL 8.0+ supports EXPLAIN ANALYZE and EXPLAIN FORMAT=JSON
  const keyword = analyze ? 'EXPLAIN ANALYZE' : 'EXPLAIN FORMAT=JSON';

  const [rows] = await pool.query(`${keyword} ${sql}`) as any;

  return JSON.stringify({
    note: analyze
      ? 'EXPLAIN ANALYZE executes the query — use with care'
      : 'Use analyze:true for actual execution statistics (MySQL 8.0+)',
    plan: rows,
  }, null, 2);
}
