// ─── MySQL — Slow queries ─────────────────────────────────────────────────────
import type { Pool } from 'mysql2/promise';

const PS_TO_MS = 1_000_000_000; // picoseconds → milliseconds

export async function listSlowQueries(pool: Pool, alias: string, thresholdMs: number, limit: number) {
  const thresholdPs = thresholdMs * PS_TO_MS;

  // Historical slow queries from performance_schema
  const [historical] = await pool.query(`
    SELECT
      LEFT(digest_text, 300)                  AS query_preview,
      count_star                              AS calls,
      ROUND(avg_timer_wait / ${PS_TO_MS}, 2) AS mean_ms,
      ROUND(sum_timer_wait / ${PS_TO_MS}, 2) AS total_ms,
      sum_rows_examined                       AS rows_examined,
      sum_no_index_used                       AS no_index_used
    FROM performance_schema.events_statements_summary_by_digest
    WHERE avg_timer_wait > ?
      AND count_star > 5
      AND digest_text IS NOT NULL
    ORDER BY avg_timer_wait DESC
    LIMIT ?
  `, [thresholdPs, limit]) as any;

  // Currently running queries exceeding threshold
  const thresholdSec = Math.floor(thresholdMs / 1000);
  const [active] = await pool.query(`
    SELECT id AS thread_id, user, db, command,
           time AS running_sec, time * 1000 AS running_ms,
           state, LEFT(info, 300) AS query_preview
    FROM information_schema.processlist
    WHERE command != 'Sleep'
      AND time >= ?
    ORDER BY time DESC
    LIMIT ?
  `, [thresholdSec, limit]) as any;

  return {
    database:                     alias,
    db_type:                      'mysql',
    threshold_ms:                 thresholdMs,
    slow_queries_historical:      historical,
    currently_running_slow:       active,
    pg_stat_statements_available: false,
    note:                         'Historical data from performance_schema.events_statements_summary_by_digest',
  };
}
