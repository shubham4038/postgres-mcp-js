// ─── MongoDB Adapter ──────────────────────────────────────────────────────────
// 100% self-contained. Does NOT import anything from postgres/ or mysql/.
import { MongoClient } from 'mongodb';
import { DatabaseAdapter, HypotheticalIndex } from '../types.js';
import { listSchemas, listObjects, getObjectDetails } from './schema.js';
import { analyzeHealth } from './health.js';
import { getTopQueries } from './queries.js';
import { explainQuery as mongoExplain } from './explain.js';
import { detectIndexMisses } from './index-miss.js';
import { analyzeLocks } from './locks.js';
import { listSlowQueries as mongoSlowQueries } from './slow-queries.js';

export class MongoDBAdapter implements DatabaseAdapter {
  readonly dbType = 'mongodb' as const;
  readonly alias: string;

  private client: MongoClient;

  // Private constructor — use MongoDBAdapter.create() for async connection
  private constructor(client: MongoClient, alias: string) {
    this.client = client;
    this.alias = alias;
  }

  static async create(url: string, alias: string): Promise<MongoDBAdapter> {
    const client = new MongoClient(url);
    await client.connect();
    return new MongoDBAdapter(client, alias);
  }

  listSchemas()                                                { return listSchemas(this.client); }
  listObjects(dbName: string, type: string)                    { return listObjects(this.client, dbName, type); }
  getObjectDetails(dbName: string, colName: string, _type: string) { return getObjectDetails(this.client, dbName, colName); }

  async executeQuery(query: string): Promise<string> {
    // query must be JSON: { db, collection, filter, sort, limit }
    let parsed: any;
    try { parsed = JSON.parse(query); } catch {
      return JSON.stringify({ error: 'Pass query as JSON: {"db":"mydb","collection":"users","filter":{"status":"active"}}' });
    }
    const db = this.client.db(parsed.db);
    let cursor = db.collection(parsed.collection).find(parsed.filter ?? {});
    if (parsed.sort)  cursor = cursor.sort(parsed.sort);
    if (parsed.limit) cursor = cursor.limit(parsed.limit);
    const docs = await cursor.toArray();
    return JSON.stringify(docs, null, 2);
  }

  explainQuery(query: string, analyze: boolean, _hypo: HypotheticalIndex[]) {
    return mongoExplain(this.client, query, analyze);
  }

  getTopQueries(sortBy: string, limit: number)                { return getTopQueries(this.client, sortBy, limit); }
  analyzeHealth(healthType: string)                            { return analyzeHealth(this.client, healthType); }
  detectIndexMisses()                                          { return detectIndexMisses(this.client); }
  analyzeLocks()                                               { return analyzeLocks(this.client); }

  async listSlowQueries(thresholdMs: number, limit: number): Promise<string> {
    const result = await mongoSlowQueries(this.client, this.alias, thresholdMs, limit);
    return JSON.stringify(result, null, 2);
  }

  async analyzeWorkloadIndexes(_maxSizeMb: number): Promise<string> {
    return JSON.stringify({
      note: 'Use detect_index_misses to find unused indexes and collections without custom indexes.',
    }, null, 2);
  }

  async analyzeQueryIndexes(queries: string[], _maxSizeMb: number): Promise<string> {
    const results = await Promise.all(queries.map(q => mongoExplain(this.client, q, false)));
    return JSON.stringify({ plans: results.map(r => JSON.parse(r)) }, null, 2);
  }

  async analyzeTableBloat(): Promise<string> {
    return JSON.stringify({
      not_supported: 'MongoDB does not have table bloat in the PostgreSQL sense.',
      alternative: 'Use analyze_health with health_type:"server" to see memory and storage statistics.',
    }, null, 2);
  }

  async close() {
    await this.client.close();
  }
}
