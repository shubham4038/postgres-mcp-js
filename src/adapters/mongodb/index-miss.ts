// ─── MongoDB — Index miss detection ──────────────────────────────────────────
import type { MongoClient } from 'mongodb';

export async function detectIndexMisses(client: MongoClient): Promise<string> {
  const dbList = await client.db('admin').command({ listDatabases: 1 });
  const recommendations: object[] = [];
  const allIndexStats: object[] = [];

  for (const dbInfo of (dbList.databases as any[])) {
    if (['admin', 'local', 'config'].includes(dbInfo.name)) continue;
    const db = client.db(dbInfo.name);
    const collections = await db.listCollections({ type: 'collection' }).toArray();

    for (const col of collections) {
      try {
        // Get index access statistics
        const indexStats = await db.collection(col.name)
          .aggregate([{ $indexStats: {} }]).toArray();

        const unused = indexStats.filter(i => (i.accesses?.ops ?? 0) === 0 && i.name !== '_id_');

        if (unused.length > 0) {
          allIndexStats.push({
            database:       dbInfo.name,
            collection:     col.name,
            unused_indexes: unused.map(i => ({
              name:     i.name,
              key:      i.key,
              since:    i.accesses?.since,
            })),
          });

          for (const idx of unused) {
            recommendations.push({
              severity: 'MEDIUM',
              issue:    'Unused index',
              location: `${dbInfo.name}.${col.name}`,
              index:    idx.name,
              fix:      `db.getSiblingDB('${dbInfo.name}').${col.name}.dropIndex('${idx.name}')`,
            });
          }
        }

        // Detect collections with no indexes other than _id
        if (indexStats.length <= 1) {
          const stats = await db.command({ collStats: col.name });
          if ((stats.count ?? 0) > 1000) {
            recommendations.push({
              severity: 'HIGH',
              issue:    'Large collection with no custom indexes',
              location: `${dbInfo.name}.${col.name}`,
              count:    stats.count,
              fix:      `Review query patterns on ${col.name} and add indexes on frequently filtered fields`,
            });
          }
        }
      } catch { /* skip */ }
    }
  }

  return JSON.stringify({
    summary: {
      collections_with_unused_indexes: allIndexStats.length,
      total_recommendations:           recommendations.length,
    },
    recommendations,
    unused_index_details: allIndexStats,
    tip: 'Use explain_query with the collection to see which indexes are being selected by the query planner',
  }, null, 2);
}
