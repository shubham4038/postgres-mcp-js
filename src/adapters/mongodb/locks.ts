// ─── MongoDB — Current operations (lock equivalent) ───────────────────────────
import type { MongoClient } from 'mongodb';

export async function analyzeLocks(client: MongoClient): Promise<string> {
  const currentOp = await client.db('admin').command({
    currentOp: 1,
    active: true,
    $comment: 'postgres-mcp-js lock analysis',
  });

  const ops = (currentOp.inprog as any[]) ?? [];

  const waiting    = ops.filter(op => op.waitingForLock);
  const longRunning = ops.filter(op => (op.secs_running ?? 0) > 5);

  const summary = ops.map(op => ({
    opid:             op.opid,
    type:             op.type,
    op:               op.op,
    ns:               op.ns,
    secs_running:     op.secs_running,
    waiting_for_lock: op.waitingForLock,
    lock_type:        op.lockStats ? Object.keys(op.lockStats) : [],
    client:           op.client,
    desc:             op.desc,
  }));

  return JSON.stringify({
    summary: {
      total_active_ops:     ops.length,
      waiting_for_lock:     waiting.length,
      long_running_ops:     longRunning.length,
    },
    operations:             summary,
    waiting_for_lock:       waiting.map(op => ({ opid: op.opid, ns: op.ns, secs_running: op.secs_running })),
    long_running_ops:       longRunning.map(op => ({ opid: op.opid, ns: op.ns, secs_running: op.secs_running, op: op.op })),
    tip: 'To kill an operation: db.adminCommand({ killOp: 1, op: <opid> })',
  }, null, 2);
}
