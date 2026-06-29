import type { Pool } from 'pg';
import { executeSafe } from '../db/safe-sql.js';

export async function analyzeLocks(pool: Pool): Promise<string> {
  const [blocking, longRunning, lockWaits, idleInTx] = await Promise.all([

    // Currently blocked queries and their blockers
    executeSafe(pool, `
      SELECT
        blocked.pid                          AS blocked_pid,
        blocked.usename                      AS blocked_user,
        LEFT(blocked.query, 150)             AS blocked_query,
        ROUND(EXTRACT(EPOCH FROM (now() - blocked.state_change))) AS blocked_for_sec,
        blocking.pid                         AS blocking_pid,
        blocking.usename                     AS blocking_user,
        LEFT(blocking.query, 150)            AS blocking_query,
        blocking.state                       AS blocking_state,
        ROUND(EXTRACT(EPOCH FROM (now() - blocking.query_start))) AS blocking_query_age_sec
      FROM pg_stat_activity blocked
      JOIN pg_locks blocked_locks
        ON blocked.pid = blocked_locks.pid
       AND NOT blocked_locks.granted
      JOIN pg_locks blocking_locks
        ON blocking_locks.granted
       AND blocked_locks.locktype      = blocking_locks.locktype
       AND blocked_locks.database      IS NOT DISTINCT FROM blocking_locks.database
       AND blocked_locks.relation      IS NOT DISTINCT FROM blocking_locks.relation
       AND blocked_locks.page          IS NOT DISTINCT FROM blocking_locks.page
       AND blocked_locks.tuple         IS NOT DISTINCT FROM blocking_locks.tuple
       AND blocked_locks.virtualxid    IS NOT DISTINCT FROM blocking_locks.virtualxid
       AND blocked_locks.transactionid IS NOT DISTINCT FROM blocking_locks.transactionid
       AND blocked_locks.classid       IS NOT DISTINCT FROM blocking_locks.classid
       AND blocked_locks.objid         IS NOT DISTINCT FROM blocking_locks.objid
       AND blocked_locks.objsubid      IS NOT DISTINCT FROM blocking_locks.objsubid
       AND blocked_locks.pid           != blocking_locks.pid
      JOIN pg_stat_activity blocking
        ON blocking.pid = blocking_locks.pid
      ORDER BY blocked_for_sec DESC
    `),

    // Long-running queries (potential lock holders)
    executeSafe(pool, `
      SELECT
        pid,
        usename,
        state,
        wait_event_type,
        wait_event,
        ROUND(EXTRACT(EPOCH FROM (now() - query_start))) AS running_sec,
        LEFT(query, 200) AS query_preview,
        backend_type
      FROM pg_stat_activity
      WHERE state != 'idle'
        AND pid != pg_backend_pid()
        AND query_start < now() - interval '30 seconds'
      ORDER BY query_start ASC
      LIMIT 15
    `),

    // Lock wait summary by relation
    executeSafe(pool, `
      SELECT
        c.relname AS table_name,
        n.nspname AS schema_name,
        l.mode,
        l.granted,
        count(*) AS count
      FROM pg_locks l
      JOIN pg_class c ON c.oid = l.relation
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r'
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      GROUP BY c.relname, n.nspname, l.mode, l.granted
      ORDER BY count DESC
      LIMIT 20
    `),

    // Idle-in-transaction sessions (hold locks without doing work)
    executeSafe(pool, `
      SELECT
        pid,
        usename,
        state,
        ROUND(EXTRACT(EPOCH FROM (now() - state_change))) AS idle_in_tx_sec,
        LEFT(query, 150) AS last_query
      FROM pg_stat_activity
      WHERE state = 'idle in transaction'
      ORDER BY state_change ASC
      LIMIT 10
    `),
  ]);

  return JSON.stringify({
    summary: {
      blocked_queries:     blocking.rows.length,
      long_running_queries: longRunning.rows.length,
      idle_in_transaction: idleInTx.rows.length,
    },
    blocking_chains: blocking.rows,
    long_running_queries: longRunning.rows,
    lock_wait_by_table: lockWaits.rows,
    idle_in_transaction_sessions: idleInTx.rows,
    tips: [
      'Idle-in-transaction sessions hold locks — consider setting idle_in_transaction_session_timeout.',
      'Long-running queries on OLTP tables often cause lock pile-ups.',
      'Use pg_cancel_backend(pid) to cancel a query; pg_terminate_backend(pid) to kill the connection.',
    ],
  }, null, 2);
}
