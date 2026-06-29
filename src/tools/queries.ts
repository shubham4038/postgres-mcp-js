import type { Pool } from 'pg';
import { executeSafe } from '../db/safe-sql.js';

export type SortBy = 'total_time' | 'mean_time' | 'resources';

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

export async function getTopQueries(
  pool: Pool,
  sortBy: SortBy = 'resources',
  limit = 10,
): Promise<string> {
  if (!(await hasPgStatStatements(pool))) {
    return JSON.stringify({
      error: 'pg_stat_statements extension is not installed. ' +
             'Run: CREATE EXTENSION pg_stat_statements; and add it to shared_preload_libraries.',
    });
  }

  const version = await getPgVersion(pool);
  // Column names differ between PG 13 and PG 14+
  const totalTime = version >= 140000 ? 'total_exec_time' : 'total_time';
  const meanTime  = version >= 140000 ? 'mean_exec_time'  : 'mean_time';

  if (sortBy === 'resources') {
    const { rows } = await executeSafe(pool, `
      WITH resource_fractions AS (
        SELECT
          query,
          calls,
          rows,
          ${totalTime} AS total_exec_time,
          ${meanTime}  AS mean_exec_time,
          stddev_exec_time,
          shared_blks_hit,
          shared_blks_read,
          shared_blks_dirtied,
          wal_bytes,
          -- What fraction of total DB time does this query use?
          ${totalTime} / NULLIF(SUM(${totalTime}) OVER (), 0) AS time_fraction,
          (shared_blks_hit + shared_blks_read)
            / NULLIF(SUM(shared_blks_hit + shared_blks_read) OVER (), 0) AS blk_fraction
        FROM pg_stat_statements
        WHERE calls > 5
      )
      SELECT
        LEFT(query, 300) AS query_preview,
        calls,
        ROUND(total_exec_time::numeric, 2) AS total_ms,
        ROUND(mean_exec_time::numeric, 2)  AS mean_ms,
        ROUND(stddev_exec_time::numeric, 2) AS stddev_ms,
        rows,
        shared_blks_hit, shared_blks_read,
        pg_size_pretty(wal_bytes) AS wal_written,
        ROUND((time_fraction * 100)::numeric, 2)  AS time_pct,
        ROUND((blk_fraction  * 100)::numeric, 2)  AS blk_pct
      FROM resource_fractions
      ORDER BY total_exec_time DESC
      LIMIT ${limit}
    `);
    return JSON.stringify(rows, null, 2);
  }

  const orderCol = sortBy === 'mean_time' ? meanTime : totalTime;
  const { rows } = await executeSafe(pool, `
    SELECT
      LEFT(query, 300) AS query_preview,
      calls,
      ROUND(${totalTime}::numeric, 2) AS total_ms,
      ROUND(${meanTime}::numeric,  2) AS mean_ms,
      rows,
      shared_blks_hit, shared_blks_read
    FROM pg_stat_statements
    WHERE calls > 5
    ORDER BY ${orderCol} DESC
    LIMIT ${limit}
  `);
  return JSON.stringify(rows, null, 2);
}
