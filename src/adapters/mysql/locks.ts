// ─── MySQL — Lock analysis ────────────────────────────────────────────────────
import type { Pool } from 'mysql2/promise';

export async function analyzeLocks(pool: Pool): Promise<string> {
  const [activeTransactions] = await pool.query(`
    SELECT
      trx_id, trx_state, trx_started,
      TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS running_sec,
      trx_requested_lock_id,
      trx_wait_started,
      trx_mysql_thread_id AS thread_id,
      LEFT(trx_query, 200) AS query_preview
    FROM information_schema.innodb_trx
    ORDER BY trx_started ASC
  `) as any;

  // Lock waits — requires performance_schema (MySQL 8.0+)
  let lockWaits: unknown[] = [];
  try {
    const [rows] = await pool.query(`
      SELECT
        w.requesting_engine_transaction_id  AS waiting_trx,
        r.processlist_id                    AS waiting_thread,
        LEFT(r.processlist_info, 150)       AS waiting_query,
        w.blocking_engine_transaction_id    AS blocking_trx,
        b.processlist_id                    AS blocking_thread,
        LEFT(b.processlist_info, 150)       AS blocking_query
      FROM performance_schema.data_lock_waits w
      JOIN performance_schema.threads r ON r.thread_id = w.requesting_thread_id
      JOIN performance_schema.threads b ON b.thread_id = w.blocking_thread_id
    `) as any;
    lockWaits = rows;
  } catch {
    // performance_schema may not be available on all MySQL versions
    lockWaits = [{ note: 'performance_schema.data_lock_waits not available (requires MySQL 8.0+)' }];
  }

  const [longRunning] = await pool.query(`
    SELECT id AS thread_id, user, host, db, command,
           time AS running_sec, state,
           LEFT(info, 200) AS query_preview
    FROM information_schema.processlist
    WHERE command != 'Sleep' AND time > 30
    ORDER BY time DESC
    LIMIT 15
  `) as any;

  const [idleTx] = await pool.query(`
    SELECT COUNT(*) AS count
    FROM information_schema.innodb_trx
    WHERE trx_query IS NULL
  `) as any;

  return JSON.stringify({
    summary: {
      active_transactions: activeTransactions.length,
      lock_waits:          lockWaits.length,
      long_running:        longRunning.length,
      idle_transactions:   (idleTx[0] as any)?.count ?? 0,
    },
    active_transactions:   activeTransactions,
    lock_waits:            lockWaits,
    long_running_queries:  longRunning,
  }, null, 2);
}
