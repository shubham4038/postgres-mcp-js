// ─── MySQL — Top queries via performance_schema ───────────────────────────────
import type { Pool } from 'mysql2/promise';

// MySQL timer is in picoseconds. 1ms = 10^9 picoseconds.
const PS_TO_MS = 1_000_000_000;

export async function getTopQueries(pool: Pool, sortBy: string, limit: number): Promise<string> {
  const orderCol = sortBy === 'mean_time' ? 'avg_timer_wait' : 'sum_timer_wait';

  const [rows] = await pool.query(`
    SELECT
      LEFT(digest_text, 300)                           AS query_preview,
      count_star                                       AS calls,
      ROUND(sum_timer_wait / ${PS_TO_MS}, 2)          AS total_ms,
      ROUND(avg_timer_wait / ${PS_TO_MS}, 2)          AS mean_ms,
      sum_rows_examined                                AS rows_examined,
      sum_rows_sent                                    AS rows_sent,
      sum_no_index_used                                AS no_index_used,
      sum_no_good_index_used                           AS no_good_index_used
    FROM performance_schema.events_statements_summary_by_digest
    WHERE count_star > 5
      AND digest_text IS NOT NULL
    ORDER BY ${orderCol} DESC
    LIMIT ?
  `, [limit]) as any;

  return JSON.stringify(rows, null, 2);
}
