import type { Pool } from 'pg';
import { executeSafe } from '../db/safe-sql.js';

export type HealthType =
  | 'index' | 'connection' | 'vacuum' | 'sequence'
  | 'replication' | 'buffer' | 'constraint' | 'all';

// ── Index health ─────────────────────────────────────────────────────────────
async function checkIndexHealth(pool: Pool) {
  const [unused, invalid, duplicates, noFkIndex] = await Promise.all([
    // Unused indexes (never scanned)
    executeSafe(pool, `
      SELECT schemaname, tablename, indexname,
             pg_size_pretty(pg_relation_size(indexrelid)) AS index_size,
             idx_scan AS times_scanned
      FROM pg_stat_user_indexes
      WHERE idx_scan = 0
        AND NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conindid = indexrelid
        )
      ORDER BY pg_relation_size(indexrelid) DESC
      LIMIT 30
    `),

    // Invalid (broken/incomplete) indexes
    executeSafe(pool, `
      SELECT n.nspname AS schemaname,
             t.relname AS tablename,
             i.relname AS indexname
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_class t ON t.oid = x.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE NOT x.indisvalid
    `),

    // Duplicate indexes (indexes on the same leading columns)
    executeSafe(pool, `
      SELECT n.nspname AS schemaname,
             t.relname AS tablename,
             i1.relname AS index1,
             i2.relname AS index2,
             pg_size_pretty(pg_relation_size(x1.indexrelid)) AS size1,
             pg_size_pretty(pg_relation_size(x2.indexrelid)) AS size2
      FROM pg_index x1
      JOIN pg_index x2
        ON x1.indrelid = x2.indrelid
        AND x1.indexrelid < x2.indexrelid
        AND x1.indkey::text = x2.indkey::text
      JOIN pg_class i1 ON i1.oid = x1.indexrelid
      JOIN pg_class i2 ON i2.oid = x2.indexrelid
      JOIN pg_class t  ON t.oid  = x1.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
    `),

    // FK columns without a supporting index
    executeSafe(pool, `
      SELECT tc.table_schema AS schemaname,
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
    `),
  ]);

  return {
    unused_indexes: unused.rows,
    invalid_indexes: invalid.rows,
    duplicate_indexes: duplicates.rows,
    fk_columns_without_index: noFkIndex.rows,
  };
}

// ── Connection health ─────────────────────────────────────────────────────────
async function checkConnectionHealth(pool: Pool) {
  const [states, settings, longRunning, idleInTx] = await Promise.all([
    executeSafe(pool, `
      SELECT state, count(*) AS count,
             ROUND(max(EXTRACT(EPOCH FROM (now() - state_change)))) AS max_duration_sec
      FROM pg_stat_activity
      WHERE pid != pg_backend_pid()
      GROUP BY state
      ORDER BY count DESC
    `),

    executeSafe(pool, `
      SELECT name, setting
      FROM pg_settings
      WHERE name IN ('max_connections', 'superuser_reserved_connections')
    `),

    executeSafe(pool, `
      SELECT pid, state, wait_event_type, wait_event,
             ROUND(EXTRACT(EPOCH FROM (now() - query_start))) AS running_sec,
             LEFT(query, 120) AS query_preview
      FROM pg_stat_activity
      WHERE state != 'idle'
        AND query_start < now() - interval '60 seconds'
        AND pid != pg_backend_pid()
      ORDER BY query_start
      LIMIT 10
    `),

    executeSafe(pool, `
      SELECT count(*) AS count
      FROM pg_stat_activity
      WHERE state = 'idle in transaction'
    `),
  ]);

  return {
    connection_states: states.rows,
    settings: settings.rows,
    long_running_queries: longRunning.rows,
    idle_in_transaction: idleInTx.rows[0],
  };
}

// ── Vacuum health ─────────────────────────────────────────────────────────────
async function checkVacuumHealth(pool: Pool) {
  const [bloated, wraparound, settings] = await Promise.all([
    executeSafe(pool, `
      SELECT schemaname, relname AS tablename,
             n_dead_tup, n_live_tup,
             ROUND(n_dead_tup * 100.0 / NULLIF(n_live_tup + n_dead_tup, 0), 2) AS dead_pct,
             last_vacuum, last_autovacuum, last_analyze, last_autoanalyze,
             pg_size_pretty(pg_total_relation_size(relid)) AS table_size
      FROM pg_stat_user_tables
      WHERE n_dead_tup > 1000
      ORDER BY n_dead_tup DESC
      LIMIT 20
    `),

    executeSafe(pool, `
      SELECT datname,
             age(datfrozenxid) AS xid_age,
             2147483647 - age(datfrozenxid) AS xid_remaining,
             ROUND(age(datfrozenxid) * 100.0 / 2147483647, 2) AS xid_pct_used
      FROM pg_database
      ORDER BY age(datfrozenxid) DESC
    `),

    executeSafe(pool, `
      SELECT name, setting, unit
      FROM pg_settings
      WHERE name IN (
        'autovacuum', 'autovacuum_vacuum_threshold',
        'autovacuum_vacuum_scale_factor', 'autovacuum_analyze_threshold'
      )
    `),
  ]);

  return {
    tables_needing_vacuum: bloated.rows,
    transaction_id_wraparound: wraparound.rows,
    autovacuum_settings: settings.rows,
  };
}

// ── Buffer health ─────────────────────────────────────────────────────────────
async function checkBufferHealth(pool: Pool) {
  const [dbStats, tableStats, bgwriter] = await Promise.all([
    executeSafe(pool, `
      SELECT datname,
             blks_read, blks_hit,
             ROUND(blks_hit * 100.0 / NULLIF(blks_hit + blks_read, 0), 2) AS cache_hit_pct,
             tup_returned, tup_fetched, tup_inserted, tup_updated, tup_deleted
      FROM pg_stat_database
      WHERE datname = current_database()
    `),

    executeSafe(pool, `
      SELECT schemaname, relname AS tablename,
             heap_blks_read, heap_blks_hit,
             ROUND(heap_blks_hit * 100.0 / NULLIF(heap_blks_hit + heap_blks_read, 0), 2) AS cache_hit_pct,
             pg_size_pretty(pg_total_relation_size(relid)) AS table_size
      FROM pg_statio_user_tables
      WHERE heap_blks_read + heap_blks_hit > 0
        AND heap_blks_hit * 100.0 / NULLIF(heap_blks_hit + heap_blks_read, 0) < 90
      ORDER BY heap_blks_read DESC
      LIMIT 15
    `),

    executeSafe(pool, `
      SELECT checkpoints_timed, checkpoints_req, checkpoint_write_time,
             buffers_clean, maxwritten_clean, buffers_backend,
             buffers_backend_fsync, buffers_alloc
      FROM pg_stat_bgwriter
    `),
  ]);

  return {
    database_cache_stats: dbStats.rows[0],
    low_cache_hit_tables: tableStats.rows,
    bgwriter_stats: bgwriter.rows[0],
  };
}

// ── Sequence health ───────────────────────────────────────────────────────────
async function checkSequenceHealth(pool: Pool) {
  const { rows } = await executeSafe(pool, `
    SELECT schemaname, sequencename,
           last_value, min_value, max_value, increment_by,
           ROUND(last_value * 100.0 / NULLIF(max_value, 0), 2) AS pct_used,
           cycle
    FROM pg_sequences
    WHERE last_value IS NOT NULL
    ORDER BY pct_used DESC NULLS LAST
  `);

  const critical = rows.filter((r) => parseFloat(r.pct_used) > 75);
  return { sequences: rows, sequences_near_exhaustion: critical };
}

// ── Replication health ────────────────────────────────────────────────────────
async function checkReplicationHealth(pool: Pool) {
  const [replicas, slots] = await Promise.all([
    executeSafe(pool, `
      SELECT client_addr, state, sync_state,
             sent_lsn, write_lsn, flush_lsn, replay_lsn,
             pg_wal_lsn_diff(sent_lsn, replay_lsn) AS lag_bytes,
             pg_size_pretty(pg_wal_lsn_diff(sent_lsn, replay_lsn)) AS lag_pretty
      FROM pg_stat_replication
      ORDER BY lag_bytes DESC NULLS LAST
    `),

    executeSafe(pool, `
      SELECT slot_name, plugin, slot_type, active,
             pg_size_pretty(
               pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)
             ) AS retained_wal,
             pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) AS retained_bytes,
             active_pid
      FROM pg_replication_slots
      ORDER BY retained_bytes DESC NULLS LAST
    `),
  ]);

  return {
    replicas: replicas.rows,
    replication_slots: slots.rows,
    is_primary: replicas.rows.length > 0 || slots.rows.length > 0,
  };
}

// ── Constraint health ─────────────────────────────────────────────────────────
async function checkConstraintHealth(pool: Pool) {
  const { rows } = await executeSafe(pool, `
    SELECT n.nspname AS schemaname,
           t.relname AS tablename,
           c.conname AS constraint_name,
           CASE c.contype
             WHEN 'c' THEN 'CHECK'
             WHEN 'f' THEN 'FOREIGN KEY'
             WHEN 'p' THEN 'PRIMARY KEY'
             WHEN 'u' THEN 'UNIQUE'
             ELSE c.contype::text
           END AS constraint_type,
           c.convalidated AS is_valid
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE NOT c.convalidated
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    ORDER BY n.nspname, t.relname
  `);

  return { invalid_constraints: rows };
}

// ── Main dispatcher ───────────────────────────────────────────────────────────
export async function analyzeDbHealth(
  pool: Pool,
  healthType: HealthType = 'all',
): Promise<string> {
  const types = healthType === 'all'
    ? ['index', 'connection', 'vacuum', 'sequence', 'replication', 'buffer', 'constraint'] as const
    : healthType.split(',').map((t) => t.trim()) as HealthType[];

  const results: Record<string, unknown> = {};

  for (const t of types) {
    try {
      if (t === 'index')       results.index       = await checkIndexHealth(pool);
      if (t === 'connection')  results.connection  = await checkConnectionHealth(pool);
      if (t === 'vacuum')      results.vacuum      = await checkVacuumHealth(pool);
      if (t === 'sequence')    results.sequence    = await checkSequenceHealth(pool);
      if (t === 'replication') results.replication = await checkReplicationHealth(pool);
      if (t === 'buffer')      results.buffer      = await checkBufferHealth(pool);
      if (t === 'constraint')  results.constraint  = await checkConstraintHealth(pool);
    } catch (err) {
      results[t] = { error: (err as Error).message };
    }
  }

  return JSON.stringify(results, null, 2);
}
