// ─── MongoDB — Slow queries via system.profile ────────────────────────────────
import type { MongoClient } from 'mongodb';

export async function listSlowQueries(
  client: MongoClient,
  alias: string,
  thresholdMs: number,
  limit: number,
) {
  const dbList = await client.db('admin').command({ listDatabases: 1 });
  const historical: object[] = [];

  for (const dbInfo of (dbList.databases as any[])) {
    if (['admin', 'local', 'config'].includes(dbInfo.name)) continue;
    const db = client.db(dbInfo.name);

    try {
      const docs = await db.collection('system.profile')
        .find({ millis: { $gte: thresholdMs } })
        .sort({ millis: -1 })
        .limit(limit)
        .project({ ns: 1, op: 1, millis: 1, ts: 1, keysExamined: 1, docsExamined: 1, planSummary: 1, command: 1 })
        .toArray();

      for (const doc of docs) {
        historical.push({ database: dbInfo.name, ...doc });
      }
    } catch { /* profiling not accessible on this DB */ }
  }

  // Currently running ops exceeding threshold
  const currentOp = await client.db('admin').command({ currentOp: 1, active: true });
  const active = ((currentOp.inprog as any[]) ?? [])
    .filter(op => (op.secs_running ?? 0) * 1000 >= thresholdMs)
    .map(op => ({
      opid:         op.opid,
      ns:           op.ns,
      op:           op.op,
      running_ms:   (op.secs_running ?? 0) * 1000,
      waiting_lock: op.waitingForLock,
    }));

  if (historical.length === 0) {
    return {
      database:                alias,
      db_type:                 'mongodb',
      threshold_ms:            thresholdMs,
      slow_queries_historical: [],
      currently_running_slow:  active,
      note: 'No profiling data. Enable with: db.setProfilingLevel(1, { slowms: ' + thresholdMs + ' })',
    };
  }

  historical.sort((a: any, b: any) => b.millis - a.millis);

  return {
    database:                alias,
    db_type:                 'mongodb',
    threshold_ms:            thresholdMs,
    slow_queries_historical: historical.slice(0, limit),
    currently_running_slow:  active,
  };
}
