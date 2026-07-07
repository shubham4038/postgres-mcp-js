// ─── MySQL — Index miss detection ─────────────────────────────────────────────
import type { Pool } from 'mysql2/promise';

export async function detectIndexMisses(pool: Pool): Promise<string> {
  // Queries with no index used (from performance_schema)
  const [noIndex] = await pool.query(`
    SELECT
      LEFT(digest_text, 250)                          AS query_preview,
      count_star                                      AS calls,
      ROUND(avg_timer_wait / 1000000000, 2)          AS mean_ms,
      sum_no_index_used                               AS no_index_used_count,
      sum_no_good_index_used                          AS no_good_index_count,
      object_schema                                   AS schema_name
    FROM performance_schema.events_statements_summary_by_digest
    WHERE (sum_no_index_used > 0 OR sum_no_good_index_used > 0)
      AND count_star > 10
    ORDER BY sum_no_index_used DESC, avg_timer_wait DESC
    LIMIT 20
  `) as any;

  // Unused indexes
  const [unusedIndexes] = await pool.query(`
    SELECT
      object_schema AS schema_name,
      object_name   AS table_name,
      index_name,
      count_star    AS times_used
    FROM performance_schema.table_io_waits_summary_by_index_usage
    WHERE count_star = 0
      AND index_name IS NOT NULL
      AND index_name != 'PRIMARY'
      AND object_schema NOT IN ('mysql','performance_schema','information_schema','sys')
    ORDER BY object_schema, object_name
    LIMIT 30
  `) as any;

  // FK columns without indexes
  const [fkNoIndex] = await pool.query(`
    SELECT
      kcu.table_schema   AS schema_name,
      kcu.table_name,
      kcu.column_name    AS fk_column,
      kcu.referenced_table_name AS references_table
    FROM information_schema.key_column_usage kcu
    JOIN information_schema.referential_constraints rc
      ON rc.constraint_name   = kcu.constraint_name
      AND rc.constraint_schema = kcu.table_schema
    WHERE NOT EXISTS (
      SELECT 1 FROM information_schema.statistics s
      WHERE s.table_schema = kcu.table_schema
        AND s.table_name   = kcu.table_name
        AND s.column_name  = kcu.column_name
        AND s.seq_in_index = 1
    )
    ORDER BY kcu.table_name, kcu.column_name
  `) as any;

  const recommendations: object[] = [];

  for (const row of (fkNoIndex as any[])) {
    recommendations.push({
      severity: 'HIGH',
      issue:    'Missing FK index',
      table:    `${row.schema_name}.${row.table_name}`,
      column:   row.fk_column,
      fix:      `CREATE INDEX idx_${row.table_name}_${row.fk_column} ON \`${row.schema_name}\`.\`${row.table_name}\` (\`${row.fk_column}\`);`,
    });
  }

  return JSON.stringify({
    summary: {
      queries_missing_index:    (noIndex as any[]).length,
      unused_indexes:           (unusedIndexes as any[]).length,
      fk_columns_without_index: (fkNoIndex as any[]).length,
    },
    recommendations,
    details: {
      queries_with_no_index_used: noIndex,
      unused_indexes:             unusedIndexes,
      fk_columns_without_index:   fkNoIndex,
    },
  }, null, 2);
}
