// ─── MongoDB — Top queries via system.profile ─────────────────────────────────
import type { MongoClient } from 'mongodb';

export async function getTopQueries(client: MongoClient, sortBy: string, limit: number): Promise<string> {
  // Check profiling status on all user databases
  const dbList = await client.db('admin').command({ listDatabases: 1 });
  const allQueries: object[] = [];

  for (const dbInfo of (dbList.databases as any[])) {
    if (['admin', 'local', 'config'].includes(dbInfo.name)) continue;
    const db = client.db(dbInfo.name);

    try {
      const profileStatus = await db.command({ profile: -1 }); // -1 = just read status
      if (profileStatus.was === 0) continue; // profiling off for this DB

      const sortField = sortBy === 'mean_time' ? 'millis' : 'millis';
      const docs = await db.collection('system.profile')
        .find({ op: { $ne: 'command' } })
        .sort({ [sortField]: -1 })
        .limit(limit)
        .project({ ns: 1, op: 1, millis: 1, ts: 1, keysExamined: 1, docsExamined: 1, planSummary: 1 })
        .toArray();

      for (const doc of docs) {
        allQueries.push({ database: dbInfo.name, ...doc });
      }
    } catch { /* profiling not accessible */ }
  }

  if (allQueries.length === 0) {
    return JSON.stringify({
      note: 'No profiling data found. Enable profiling on a database with: db.setProfilingLevel(1, { slowms: 100 })',
      queries: [],
    }, null, 2);
  }

  allQueries.sort((a: any, b: any) => b.millis - a.millis);
  return JSON.stringify(allQueries.slice(0, limit), null, 2);
}
