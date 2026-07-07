// ─── MySQL — Health checks ────────────────────────────────────────────────────
import type { Pool } from 'mysql2/promise';

async function checkConnections(pool: Pool) {
  const [[maxConn]] = await pool.query(`SELECT @@max_connections AS max_connections`) as any;
  const [threads]   = await pool.query(`SHOW STATUS LIKE 'Threads_%'`) as any;
  const [processes] = await pool.query(`
    SELECT id, user, host, db, command, time AS seconds, state, LEFT(info, 150) AS query_preview
    FROM information_schema.processlist
    WHERE command != 'Sleep'
    ORDER BY time DESC
    LIMIT 20
  `) as any;

  return { max_connections: maxConn.max_connections, thread_status: threads, active_processes: processes };
}

async function checkSlowQueryLog(pool: Pool) {
  const [[slowLogEnabled]] = await pool.query(
    `SELECT @@slow_query_log AS enabled, @@long_query_time AS threshold_sec`,
  ) as any;
  return { slow_query_log: slowLogEnabled };
}

async function checkIndexUsage(pool: Pool) {
  const [unused] = await pool.query(`
    SELECT object_schema, object_name AS table_name, index_name, count_star AS times_used
    FROM performance_schema.table_io_waits_summary_by_index_usage
    WHERE count_star = 0
      AND index_name IS NOT NULL
      AND index_name != 'PRIMARY'
      AND object_schema NOT IN ('mysql','performance_schema','information_schema','sys')
    ORDER BY object_schema, object_name
    LIMIT 30
  `) as any;
  return { unused_indexes: unused };
}

async function checkBufferPool(pool: Pool) {
  const [status] = await pool.query(`SHOW STATUS LIKE 'Innodb_buffer_pool%'`) as any;
  const statusMap: Record<string, string> = {};
  for (const row of status) statusMap[row.Variable_name] = row.Value;

  const hit = parseInt(statusMap['Innodb_buffer_pool_read_requests'] ?? '0');
  const miss = parseInt(statusMap['Innodb_buffer_pool_reads'] ?? '0');
  const hitRatio = hit > 0 ? ((hit - miss) / hit * 100).toFixed(2) : 'N/A';

  return {
    buffer_pool_size_bytes: statusMap['Innodb_buffer_pool_bytes_data'],
    read_requests: hit,
    disk_reads: miss,
    cache_hit_pct: hitRatio,
    raw: statusMap,
  };
}

async function checkTableSizes(pool: Pool) {
  const [rows] = await pool.query(`
    SELECT
      table_schema AS schema_name,
      table_name,
      engine,
      table_rows                              AS estimated_rows,
      ROUND(data_length   / 1024 / 1024, 2)  AS data_mb,
      ROUND(index_length  / 1024 / 1024, 2)  AS index_mb,
      ROUND((data_length + index_length) / 1024 / 1024, 2) AS total_mb
    FROM information_schema.tables
    WHERE table_schema NOT IN ('mysql','performance_schema','information_schema','sys')
    ORDER BY (data_length + index_length) DESC
    LIMIT 20
  `) as any;
  return { largest_tables: rows };
}

export async function analyzeHealth(pool: Pool, healthType: string): Promise<string> {
  const types = healthType === 'all'
    ? ['connection', 'index', 'buffer', 'tables', 'slow_log']
    : healthType.split(',').map(t => t.trim());

  const results: Record<string, unknown> = {};

  for (const t of types) {
    try {
      if (t === 'connection') results.connection = await checkConnections(pool);
      if (t === 'index')      results.index      = await checkIndexUsage(pool);
      if (t === 'buffer')     results.buffer     = await checkBufferPool(pool);
      if (t === 'tables')     results.tables     = await checkTableSizes(pool);
      if (t === 'slow_log')   results.slow_log   = await checkSlowQueryLog(pool);
    } catch (e) {
      results[t] = { error: (e as Error).message };
    }
  }

  return JSON.stringify(results, null, 2);
}
