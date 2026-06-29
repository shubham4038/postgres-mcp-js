import type { Pool } from 'pg';
import { executeSafe } from '../db/safe-sql.js';

interface IndexCandidate {
  table: string;
  schema: string;
  columns: string[];
  estimated_benefit: string;
  reason: string;
}

async function hasPgStatStatements(pool: Pool): Promise<boolean> {
  const { rows } = await executeSafe(pool, `
    SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements' LIMIT 1
  `);
  return rows.length > 0;
}

async function hasHypoPg(pool: Pool): Promise<boolean> {
  const { rows } = await executeSafe(pool, `
    SELECT 1 FROM pg_extension WHERE extname = 'hypopg' LIMIT 1
  `);
  return rows.length > 0;
}

/**
 * Extract candidate index columns from WHERE/JOIN patterns using pg_stat_statements.
 * This is a heuristic approach; use hypopg for cost simulation when available.
 */
async function extractCandidates(pool: Pool, maxIndexSizeMb: number): Promise<IndexCandidate[]> {
  const candidates: IndexCandidate[] = [];

  // Tables with sequential scans on large relations
  const { rows: seqScans } = await executeSafe(pool, `
    SELECT
      schemaname,
      relname AS tablename,
      seq_scan,
      seq_tup_read,
      idx_scan,
      pg_size_pretty(pg_relation_size(relid)) AS table_size,
      pg_relation_size(relid) AS size_bytes,
      n_live_tup
    FROM pg_stat_user_tables
    WHERE seq_scan > 50
      AND pg_relation_size(relid) > 1024 * 1024   -- > 1 MB
      AND seq_scan > COALESCE(idx_scan, 0)
    ORDER BY seq_scan * pg_relation_size(relid) DESC
    LIMIT 20
  `);

  for (const row of seqScans) {
    // Check if the table has any non-PK index
    const { rows: existingIndexes } = await executeSafe(pool, `
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = $1 AND tablename = $2
        AND indexname NOT LIKE 'pk_%'
        AND indexname NOT LIKE '%_pkey'
      LIMIT 5
    `, [row.schemaname, row.tablename]);

    candidates.push({
      table: row.tablename,
      schema: row.schemaname,
      columns: ['<identify_from_slow_queries>'],
      estimated_benefit: `High — ${row.seq_scan} sequential scans on ${row.table_size} table`,
      reason: `Sequential scan to index scan ratio is poor (${row.seq_scan} seq vs ${row.idx_scan ?? 0} idx). ` +
              `Existing indexes: ${existingIndexes.map((i) => i.indexname).join(', ') || 'none'}`,
    });
  }

  return candidates;
}

/**
 * Use hypopg to estimate cost improvement for a proposed index.
 */
async function estimateWithHypoPg(
  pool: Pool,
  query: string,
  table: string,
  schema: string,
  columns: string[],
): Promise<{ before: number; after: number; improvement_pct: number } | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET TRANSACTION READ ONLY');
    await client.query('SET LOCAL statement_timeout = 30000');

    const cols = columns.join(', ');
    await client.query(
      `SELECT hypopg_create_index('CREATE INDEX ON ${schema}.${table} (${cols})')`,
    );

    const { rows: after } = await client.query(`EXPLAIN (FORMAT JSON) ${query}`);
    const afterCost = after[0]?.['QUERY PLAN']?.[0]?.Plan?.['Total Cost'] ?? 0;

    await client.query('SELECT hypopg_reset()');

    const { rows: before } = await client.query(`EXPLAIN (FORMAT JSON) ${query}`);
    const beforeCost = before[0]?.['QUERY PLAN']?.[0]?.Plan?.['Total Cost'] ?? 0;

    await client.query('ROLLBACK');

    if (beforeCost === 0) return null;
    const improvement_pct = ((beforeCost - afterCost) / beforeCost) * 100;
    return { before: beforeCost, after: afterCost, improvement_pct };
  } catch {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    return null;
  } finally {
    client.release();
  }
}

export async function analyzeWorkloadIndexes(
  pool: Pool,
  maxIndexSizeMb = 10_000,
): Promise<string> {
  if (!(await hasPgStatStatements(pool))) {
    return JSON.stringify({
      error: 'pg_stat_statements not installed. Run: CREATE EXTENSION pg_stat_statements;',
    });
  }

  const hypoPgAvailable = await hasHypoPg(pool);

  // Get the slowest queries by total execution time
  const { rows: topQueries } = await executeSafe(pool, `
    SELECT
      query,
      calls,
      total_exec_time,
      mean_exec_time,
      shared_blks_read,
      rows
    FROM pg_stat_statements
    WHERE calls > 10
      AND (shared_blks_read > 100 OR total_exec_time > 1000)
    ORDER BY total_exec_time DESC
    LIMIT 20
  `);

  const candidates = await extractCandidates(pool, maxIndexSizeMb);

  // Get tables with the worst FK coverage
  const { rows: missingFkIndexes } = await executeSafe(pool, `
    SELECT DISTINCT
      tc.table_schema AS schemaname,
      tc.table_name,
      kcu.column_name AS fk_column,
      ccu.table_name AS references_table
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON kcu.constraint_name = tc.constraint_name
      AND kcu.table_schema = tc.table_schema
    JOIN information_schema.constraint_column_usage ccu
      ON ccu.constraint_name = tc.constraint_name
    WHERE tc.constraint_type = 'FOREIGN KEY'
      AND NOT EXISTS (
        SELECT 1 FROM pg_indexes pi
        WHERE pi.schemaname = tc.table_schema
          AND pi.tablename  = tc.table_name
          AND pi.indexdef   LIKE '%' || kcu.column_name || '%'
      )
    ORDER BY tc.table_name, kcu.column_name
    LIMIT 20
  `);

  const recommendations: object[] = [];

  // FK index recommendations
  for (const row of missingFkIndexes) {
    recommendations.push({
      priority: 'HIGH',
      type: 'missing_fk_index',
      schema: row.schemaname,
      table: row.table_name,
      column: row.fk_column,
      suggested_sql: `CREATE INDEX CONCURRENTLY idx_${row.table_name}_${row.fk_column} ` +
                     `ON ${row.schemaname}.${row.table_name} (${row.fk_column});`,
      reason: `FK column "${row.fk_column}" on "${row.table_name}" has no index — ` +
              `can cause full scans on DELETE/UPDATE of "${row.references_table}"`,
    });
  }

  // Seq scan recommendations
  for (const c of candidates) {
    recommendations.push({
      priority: 'MEDIUM',
      type: 'sequential_scan_hotspot',
      schema: c.schema,
      table: c.table,
      estimated_benefit: c.estimated_benefit,
      reason: c.reason,
      action: `Identify the WHERE/ORDER BY columns in slow queries against "${c.table}" ` +
              `and create a targeted index. Use explain_query with hypothetical_indexes to validate.`,
    });
  }

  return JSON.stringify({
    hypopg_available: hypoPgAvailable,
    top_resource_queries: topQueries.map((q) => ({
      query_preview: q.query.substring(0, 200),
      calls: q.calls,
      total_ms: Math.round(q.total_exec_time),
      mean_ms: Math.round(q.mean_exec_time),
      blks_read: q.shared_blks_read,
    })),
    recommendations,
    tip: hypoPgAvailable
      ? 'hypopg is installed — use explain_query with hypothetical_indexes to simulate index costs.'
      : 'Install hypopg for accurate index cost simulation: CREATE EXTENSION hypopg;',
  }, null, 2);
}

export async function analyzeQueryIndexes(
  pool: Pool,
  queries: string[],
  maxIndexSizeMb = 10_000,
): Promise<string> {
  if (queries.length > 10) {
    return JSON.stringify({ error: 'Maximum 10 queries allowed per call.' });
  }

  const hypoPgAvailable = await hasHypoPg(pool);
  const results = [];

  for (const query of queries) {
    const entry: Record<string, unknown> = { query: query.substring(0, 200) };

    try {
      // Get the EXPLAIN plan
      const { rows } = await executeSafe(pool, `EXPLAIN (FORMAT JSON) ${query}`);
      const plan = rows[0]?.['QUERY PLAN']?.[0];
      entry.plan_cost = plan?.Plan?.['Total Cost'];
      entry.plan_type = plan?.Plan?.['Node Type'];

      // Look for sequential scans in the plan
      const planText = JSON.stringify(plan);
      entry.has_seq_scan = planText.includes('"Seq Scan"');

      if (hypoPgAvailable && entry.has_seq_scan) {
        entry.note = 'Sequential scan detected — use explain_query with hypothetical_indexes to test specific index proposals';
      }
    } catch (err) {
      entry.error = (err as Error).message;
    }

    results.push(entry);
  }

  return JSON.stringify({
    hypopg_available: hypoPgAvailable,
    analysis: results,
    next_step: 'Use explain_query with hypothetical_indexes to simulate specific index configurations',
  }, null, 2);
}
