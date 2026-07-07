// ─── MongoDB — Schema inspection ──────────────────────────────────────────────
import type { MongoClient } from 'mongodb';

export async function listSchemas(client: MongoClient): Promise<string> {
  const result = await client.db('admin').command({ listDatabases: 1 });
  const databases = (result.databases as any[]).map(db => ({
    name:      db.name,
    size_mb:   (db.sizeOnDisk / 1024 / 1024).toFixed(2),
    empty:     db.empty,
    type:      ['admin', 'local', 'config'].includes(db.name) ? 'System' : 'User',
  }));
  return JSON.stringify(databases, null, 2);
}

export async function listObjects(client: MongoClient, dbName: string, objectType: string): Promise<string> {
  const db = client.db(dbName);

  if (objectType === 'view') {
    const views = await db.listCollections({ type: 'view' }).toArray();
    return JSON.stringify(views, null, 2);
  }

  const collections = await db.listCollections({ type: 'collection' }).toArray();
  const details = await Promise.all(
    collections.map(async col => {
      try {
        const stats = await db.command({ collStats: col.name });
        return {
          name:          col.name,
          type:          col.type,
          count:         stats.count,
          size_mb:       (stats.size / 1024 / 1024).toFixed(2),
          avg_obj_size:  stats.avgObjSize,
          index_count:   stats.nindexes,
        };
      } catch {
        return { name: col.name, type: col.type };
      }
    }),
  );
  return JSON.stringify(details, null, 2);
}

export async function getObjectDetails(client: MongoClient, dbName: string, collectionName: string): Promise<string> {
  const db = client.db(dbName);
  const collection = db.collection(collectionName);

  const [indexes, stats, sampleDoc] = await Promise.all([
    collection.indexes(),
    db.command({ collStats: collectionName }).catch(() => null),
    collection.findOne({}).catch(() => null),
  ]);

  return JSON.stringify({
    indexes,
    stats: stats ? {
      count:        stats.count,
      size_mb:      (stats.size / 1024 / 1024).toFixed(2),
      avg_obj_size: stats.avgObjSize,
      index_sizes:  stats.indexSizes,
    } : null,
    sample_document_keys: sampleDoc ? Object.keys(sampleDoc) : [],
  }, null, 2);
}
