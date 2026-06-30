import type { Pool } from 'pg';
import { executeSafe } from '../db/safe-sql.js';
import { getPool, listDatabases } from '../db/pool.js';

async function hasPgStatStatements(pool: Pool): Promise<boolean> {
  const { rows } = await executeSafe(pool, `
    SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements' LIMIT 1
  `);
  return rows.length > 0;
}

async function getPgVersion(pool: Pool): Promise<number> {
  const { rows } = await executeSafe(pool, 'SHOW server_version_num');
  return parseInt(rows[0]?.server_version_num ?? '140000', 10);
}

async function slowQueriesFromOneDb(
  pool: Pool,
  alias: string,
  thresholdMs: number,
  limit: number,
) {
  const [hasStats, version] = await Promise.all([
    hasPgStatStatements(pool),
    getPgVersion(pool),
  ]);

  const totalTime = version >= 140_000 ? 'total_exec_time' : 'total_time';
  const meanTime  = version >= 140_000 ? 'mean_exec_time'  : 'mean_time';

  // Historical slow queries from pg_stat_statements
  let historical: object[] = [];
  if (hasStats) {
    const { rows } = await executeSafe(pool, `
      SELECT
        LEFT(query, 300)                        AS query_preview,
        calls,
        ROUND(${totalTime}::numeric, 2)         AS total_ms,
        ROUND(${meanTime}::numeric, 2)          AS mean_ms,
        ROUND(stddev_exec_time::numeric, 2)     AS stddev_ms,
        rows                                    AS rows_returned,
        shared_blks_hit                         AS blks_hit,
        shared_blks_read                        AS blks_read,
        ROUND(
          shared_blks_read * 100.0
          / NULLIF(shared_blks_hit + shared_blks_read, 0), 1
        )                                       AS cache_miss_pct
      FROM pg_stat_statements
      WHERE ${meanTime} >= $1
        AND calls > 5
      ORDER BY ${meanTime} DESC
      LIMIT $2
    `, [thresholdMs, limit]);
    historical = rows;
  }

  // Queries currently running longer than the threshold
  const { rows: active } = await executeSafe(pool, `
    SELECT
      pid,
      usename                                                        AS user,
      state,
      wait_event_type,
      wait_event,
      ROUND(EXTRACT(EPOCH FROM (now() - query_start)) * 1000)        AS running_ms,
      LEFT(query, 300)                                               AS query_preview
    FROM pg_stat_activity
    WHERE state NOT IN ('idle', 'idle in transaction (aborted)')
      AND pid  != pg_backend_pid()
      AND query_start < now() - ($1 || ' milliseconds')::interval
    ORDER BY query_start ASC
    LIMIT $2
  `, [thresholdMs, limit]);

  return {
    database:                    alias,
    pg_stat_statements_available: hasStats,
    threshold_ms:                thresholdMs,
    slow_queries_historical:     historical,
    currently_running_slow:      active,
  };
}

/**
 * Query ALL configured databases in parallel and return a unified slow-query report.
 */
export async function listSlowQueries(
  thresholdMs = 1_000,
  limit = 20,
): Promise<string> {
  const aliases = listDatabases();

  const results = await Promise.allSettled(
    aliases.map((alias) =>
      slowQueriesFromOneDb(getPool(alias), alias, thresholdMs, limit),
    ),
  );

  const report = results.map((result, i) => {
    if (result.status === 'fulfilled') return result.value;
    return {
      database: aliases[i],
      error: (result.reason as Error).message,
    };
  });

  const totalHistorical = report.reduce(
    (sum, r) => sum + ('slow_queries_historical' in r ? (r.slow_queries_historical as object[]).length : 0),
    0,
  );
  const totalActive = report.reduce(
    (sum, r) => sum + ('currently_running_slow' in r ? (r.currently_running_slow as object[]).length : 0),
    0,
  );

  return JSON.stringify({
    summary: {
      databases_queried:         aliases,
      threshold_ms:              thresholdMs,
      total_historical_slow:     totalHistorical,
      total_currently_running:   totalActive,
    },
    results: report,
  }, null, 2);
}
