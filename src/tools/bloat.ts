import type { Pool } from 'pg';
import { executeSafe } from '../db/safe-sql.js';

export async function analyzeTableBloat(pool: Pool): Promise<string> {
  const [tableBloat, indexBloat, toastBloat] = await Promise.all([

    // Table bloat — dead tuples as a proxy for bloat
    executeSafe(pool, `
      SELECT
        schemaname,
        relname AS tablename,
        n_live_tup  AS live_tuples,
        n_dead_tup  AS dead_tuples,
        ROUND(n_dead_tup * 100.0 / NULLIF(n_live_tup + n_dead_tup, 0), 2) AS bloat_pct,
        pg_size_pretty(pg_relation_size(relid))                           AS table_size,
        pg_size_pretty(pg_total_relation_size(relid))                     AS total_size,
        last_vacuum,
        last_autovacuum,
        CASE
          WHEN last_autovacuum IS NULL AND last_vacuum IS NULL THEN 'Never vacuumed'
          WHEN GREATEST(last_vacuum, last_autovacuum) < now() - interval '7 days' THEN 'Stale (> 7 days)'
          ELSE 'OK'
        END AS vacuum_status
      FROM pg_stat_user_tables
      WHERE pg_relation_size(relid) > 1024 * 1024   -- > 1 MB
      ORDER BY n_dead_tup DESC
      LIMIT 20
    `),

    // Index bloat — indexes bigger than the relation they cover can hint at bloat
    executeSafe(pool, `
      SELECT
        ix.schemaname,
        ix.tablename,
        ix.indexname,
        pg_size_pretty(pg_relation_size(ix.schemaname || '.' || ix.indexname))  AS index_size,
        pg_size_pretty(pg_relation_size(ix.schemaname || '.' || ix.tablename))  AS table_size,
        ROUND(
          pg_relation_size(ix.schemaname || '.' || ix.indexname) * 100.0
          / NULLIF(pg_relation_size(ix.schemaname || '.' || ix.tablename), 0),
          1
        ) AS index_to_table_pct,
        s.idx_scan AS times_used
      FROM pg_indexes ix
      JOIN pg_stat_user_indexes s
        ON s.schemaname = ix.schemaname AND s.indexrelname = ix.indexname
      WHERE pg_relation_size(ix.schemaname || '.' || ix.indexname) > 1024 * 1024
      ORDER BY pg_relation_size(ix.schemaname || '.' || ix.indexname) DESC
      LIMIT 20
    `),

    // TOAST table bloat (often overlooked)
    executeSafe(pool, `
      SELECT
        n.nspname AS schemaname,
        c.relname AS tablename,
        t.relname AS toast_tablename,
        pg_size_pretty(pg_relation_size(t.oid)) AS toast_size
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_class t ON t.oid = c.reltoastrelid
      WHERE c.relkind = 'r'
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND pg_relation_size(t.oid) > 1024 * 1024 * 10  -- > 10 MB toast
      ORDER BY pg_relation_size(t.oid) DESC
      LIMIT 10
    `),
  ]);

  // Identify critical bloat
  const critical = tableBloat.rows.filter(
    (r) => parseFloat(r.bloat_pct) > 30 && parseInt(r.dead_tuples) > 10000,
  );

  const recommendations: string[] = [];
  for (const row of critical) {
    recommendations.push(
      `VACUUM ANALYZE ${row.schemaname}.${row.tablename}; ` +
      `-- ${row.bloat_pct}% bloat, ${row.dead_tuples} dead tuples`,
    );
  }

  return JSON.stringify({
    summary: {
      tables_analyzed: tableBloat.rows.length,
      critically_bloated: critical.length,
    },
    table_bloat: tableBloat.rows,
    index_bloat: indexBloat.rows,
    large_toast_tables: toastBloat.rows,
    vacuum_recommendations: recommendations,
    tips: [
      'Run VACUUM ANALYZE on tables with > 20% bloat.',
      'VACUUM FULL reclaims disk space but requires an exclusive lock — schedule during maintenance windows.',
      'Check autovacuum settings with: SELECT * FROM pg_settings WHERE name LIKE \'autovacuum%\';',
      'Index bloat > 100% of table size often means the index needs REINDEX CONCURRENTLY.',
    ],
  }, null, 2);
}
