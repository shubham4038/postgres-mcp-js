// ─── MongoDB — Health checks ──────────────────────────────────────────────────
import type { MongoClient } from 'mongodb';

async function checkServerStatus(client: MongoClient) {
  const status = await client.db('admin').command({ serverStatus: 1 });
  return {
    version:          status.version,
    uptime_seconds:   status.uptimeSeconds,
    connections: {
      current:        status.connections?.current,
      available:      status.connections?.available,
      total_created:  status.connections?.totalCreated,
    },
    operations: {
      insert:  status.opcounters?.insert,
      query:   status.opcounters?.query,
      update:  status.opcounters?.update,
      delete:  status.opcounters?.delete,
      getmore: status.opcounters?.getmore,
      command: status.opcounters?.command,
    },
    memory: {
      resident_mb: status.mem?.resident,
      virtual_mb:  status.mem?.virtual,
    },
    repl: status.repl ?? null,
  };
}

async function checkIndexes(client: MongoClient) {
  const dbList = await client.db('admin').command({ listDatabases: 1 });
  const results: object[] = [];

  for (const dbInfo of (dbList.databases as any[])) {
    if (['admin', 'local', 'config'].includes(dbInfo.name)) continue;
    const db = client.db(dbInfo.name);
    const collections = await db.listCollections({ type: 'collection' }).toArray();

    for (const col of collections) {
      try {
        const indexStats = await db.collection(col.name)
          .aggregate([{ $indexStats: {} }]).toArray();
        const unused = indexStats.filter(i => (i.accesses?.ops ?? 0) === 0 && i.name !== '_id_');
        if (unused.length > 0) {
          results.push({ database: dbInfo.name, collection: col.name, unused_indexes: unused.map(i => i.name) });
        }
      } catch { /* skip collections with errors */ }
    }
  }
  return { unused_indexes_by_collection: results };
}

async function checkReplication(client: MongoClient) {
  try {
    const status = await client.db('admin').command({ replSetGetStatus: 1 });
    return {
      set_name: status.set,
      members: (status.members as any[]).map(m => ({
        name:     m.name,
        state:    m.stateStr,
        health:   m.health,
        lag_sec:  m.optimeDate ? undefined : null,
      })),
    };
  } catch {
    return { note: 'Not a replica set or no access to replSetGetStatus' };
  }
}

export async function analyzeHealth(client: MongoClient, healthType: string): Promise<string> {
  const types = healthType === 'all'
    ? ['server', 'index', 'replication']
    : healthType.split(',').map(t => t.trim());

  const results: Record<string, unknown> = {};

  for (const t of types) {
    try {
      if (t === 'server')      results.server      = await checkServerStatus(client);
      if (t === 'index')       results.index       = await checkIndexes(client);
      if (t === 'replication') results.replication = await checkReplication(client);
    } catch (e) {
      results[t] = { error: (e as Error).message };
    }
  }

  return JSON.stringify(results, null, 2);
}
