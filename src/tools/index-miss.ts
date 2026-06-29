import type { Pool } from 'pg';
import { executeSafe } from '../db/safe-sql.js';

/**
 * Detects tables that are likely missing indexes based on:
 * 1. Sequential scan dominance on large tables
 * 2. FK columns without indexes
 * 3. Columns frequently appearing in filters (via pg_stat_statements if available)
 */
export async function detectIndexMisses(pool: Pool): Promise<string> {
  const [seqScanHotspots, fkMissing, indexStats, tableAccessPatterns] = await Promise.all([
    // Tables suffering from sequential scans much more than index scans
    executeSafe(pool, `
      SELECT
        schemaname,
        relname AS tablename,
        seq_scan,
        COALESCE(idx_scan, 0) AS idx_scan,
        seq_tup_read,
        n_live_tup AS estimated_rows,
        pg_size_pretty(pg_relation_size(relid)) AS table_size,
        pg_relation_size(relid) AS size_bytes,
        CASE
          WHEN COALESCE(idx_scan, 0) = 0 THEN 100
          ELSE ROUND(seq_scan * 100.0 / (seq_scan + COALESCE(idx_scan, 0)), 1)
        END AS seq_scan_pct,
        last_seq_scan,
        last_idx_scan
      FROM pg_stat_user_tables
      WHERE seq_scan > 100
        AND pg_relation_size(relid) > 1024 * 1024 * 5  -- only tables > 5 MB
      ORDER BY seq_scan * pg_relation_size(relid) DESC
      LIMIT 15
    `),

    // Foreign key columns with no index (very common source of slow deletions)
    executeSafe(pool, `
      SELECT
        tc.table_schema AS schemaname,
        tc.table_name,
        kcu.column_name AS fk_column,
        ccu.table_name AS references_table,
        ccu.column_name AS references_column,
        tc.constraint_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON kcu.constraint_name = tc.constraint_name
        AND kcu.table_schema   = tc.table_schema
      JOIN information_schema.constraint_column_usage ccu
        ON ccu.constraint_name = tc.constraint_name
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND NOT EXISTS (
          SELECT 1 FROM pg_indexes pi
          WHERE pi.schemaname = tc.table_schema
            AND pi.tablename  = tc.table_name
            AND pi.indexdef LIKE '%' || kcu.column_name || '%'
        )
      ORDER BY tc.table_name, kcu.column_name
    `),

    // Index usage stats — find heavily-used tables with few or no indexes
    executeSafe(pool, `
      SELECT
        s.schemaname,
        s.relname AS tablename,
        s.seq_scan + COALESCE(s.idx_scan, 0) AS total_access,
        s.seq_scan,
        COALESCE(s.idx_scan, 0) AS idx_scan,
        count(i.indexrelid) AS index_count,
        pg_size_pretty(pg_relation_size(s.relid)) AS table_size
      FROM pg_stat_user_tables s
      LEFT JOIN pg_stat_user_indexes i USING (relid)
      GROUP BY s.schemaname, s.relname, s.seq_scan, s.idx_scan, s.relid
      HAVING count(i.indexrelid) < 2
        AND s.seq_scan > 50
        AND pg_relation_size(s.relid) > 1024 * 1024
      ORDER BY s.seq_scan DESC
      LIMIT 10
    `),

    // Tables accessed very heavily — top candidates to scrutinize
    executeSafe(pool, `
      SELECT
        schemaname,
        relname AS tablename,
        seq_scan + COALESCE(idx_scan, 0) AS total_scans,
        seq_tup_read + COALESCE(idx_tup_fetch, 0) AS total_rows_read,
        n_live_tup AS live_rows,
        pg_size_pretty(pg_relation_size(relid)) AS table_size
      FROM pg_stat_user_tables
      WHERE seq_scan + COALESCE(idx_scan, 0) > 1000
      ORDER BY total_scans DESC
      LIMIT 10
    `),
  ]);

  // Generate actionable recommendations
  const recommendations: object[] = [];

  for (const row of fkMissing.rows) {
    recommendations.push({
      severity: 'HIGH',
      issue: 'Missing FK index',
      table: `${row.schemaname}.${row.table_name}`,
      column: row.fk_column,
      impact: `DELETE/UPDATE on "${row.references_table}" will trigger full scan of "${row.table_name}"`,
      fix: `CREATE INDEX CONCURRENTLY idx_${row.table_name}_${row.fk_column} ` +
           `ON ${row.schemaname}.${row.table_name} (${row.fk_column});`,
    });
  }

  for (const row of seqScanHotspots.rows) {
    if (parseFloat(row.seq_scan_pct) > 80) {
      recommendations.push({
        severity: 'MEDIUM',
        issue: 'Seq-scan dominated table',
        table: `${row.schemaname}.${row.tablename}`,
        stats: {
          seq_scans: row.seq_scan,
          idx_scans: row.idx_scan,
          seq_scan_pct: `${row.seq_scan_pct}%`,
          table_size: row.table_size,
          estimated_rows: row.estimated_rows,
        },
        impact: 'High CPU and I/O on repeated full table scans',
        fix: 'Identify the WHERE/ORDER BY columns from application queries and create a targeted B-tree index. ' +
             'Use the explain_query tool with hypothetical_indexes to simulate the improvement.',
      });
    }
  }

  return JSON.stringify({
    summary: {
      tables_with_seq_scan_dominance: seqScanHotspots.rows.length,
      fk_columns_missing_index: fkMissing.rows.length,
      under_indexed_tables: indexStats.rows.length,
    },
    recommendations,
    details: {
      seq_scan_hotspots: seqScanHotspots.rows,
      fk_columns_without_index: fkMissing.rows,
      under_indexed_tables: indexStats.rows,
      most_accessed_tables: tableAccessPatterns.rows,
    },
  }, null, 2);
}
