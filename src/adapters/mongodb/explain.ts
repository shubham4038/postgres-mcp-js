// ─── MongoDB — Explain ────────────────────────────────────────────────────────
import type { MongoClient } from 'mongodb';

export async function explainQuery(client: MongoClient, query: string, analyze: boolean): Promise<string> {
  // query must be JSON: { db: "mydb", collection: "users", filter: {...}, sort: {...} }
  let parsed: { db: string; collection: string; filter?: object; sort?: object; limit?: number };

  try {
    parsed = JSON.parse(query);
  } catch {
    return JSON.stringify({
      error: 'For MongoDB, pass query as JSON: {"db":"mydb","collection":"users","filter":{"status":"active"}}',
    });
  }

  const db = client.db(parsed.db);
  const col = db.collection(parsed.collection);

  const verbosity = analyze ? 'executionStats' : 'queryPlanner';
  let cursor = col.find(parsed.filter ?? {});
  if (parsed.sort) cursor = cursor.sort(parsed.sort as any);
  if (parsed.limit) cursor = cursor.limit(parsed.limit);

  const plan = await cursor.explain(verbosity);

  return JSON.stringify({
    verbosity,
    query_planner:   plan.queryPlanner,
    execution_stats: analyze ? plan.executionStats : undefined,
    tip: !analyze
      ? 'Pass analyze:true to get actual execution statistics (runs the query)'
      : undefined,
  }, null, 2);
}
