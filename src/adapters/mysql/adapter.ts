// ─── MySQL Adapter ────────────────────────────────────────────────────────────
// 100% self-contained. Does NOT import anything from postgres/ or mongodb/.
import mysql from 'mysql2/promise';
import { DatabaseAdapter, HypotheticalIndex } from '../types.js';
import { listSchemas, listObjects, getObjectDetails } from './schema.js';
import { analyzeHealth } from './health.js';
import { getTopQueries } from './queries.js';
import { explainQuery as mysqlExplain } from './explain.js';
import { detectIndexMisses } from './index-miss.js';
import { analyzeLocks } from './locks.js';
import { listSlowQueries as mysqlSlowQueries } from './slow-queries.js';

export class MySQLAdapter implements DatabaseAdapter {
  readonly dbType = 'mysql' as const;
  readonly alias: string;

  private pool: mysql.Pool;

  constructor(url: string, alias: string) {
    this.pool = mysql.createPool(url);
    this.alias = alias;
  }

  listSchemas()                                              { return listSchemas(this.pool); }
  listObjects(schema: string, type: string)                  { return listObjects(this.pool, schema, type); }
  getObjectDetails(schema: string, name: string, _type: string) { return getObjectDetails(this.pool, schema, name); }

  async executeQuery(query: string) {
    const [rows] = await this.pool.query(query) as any;
    return JSON.stringify(rows, null, 2);
  }

  explainQuery(query: string, analyze: boolean, _hypotheticalIndexes: HypotheticalIndex[]) {
    return mysqlExplain(this.pool, query, analyze);
  }

  getTopQueries(sortBy: string, limit: number)               { return getTopQueries(this.pool, sortBy, limit); }
  analyzeHealth(healthType: string)                           { return analyzeHealth(this.pool, healthType); }
  detectIndexMisses()                                         { return detectIndexMisses(this.pool); }
  analyzeLocks()                                              { return analyzeLocks(this.pool); }

  async listSlowQueries(thresholdMs: number, limit: number): Promise<string> {
    const result = await mysqlSlowQueries(this.pool, this.alias, thresholdMs, limit);
    return JSON.stringify(result, null, 2);
  }

  async analyzeWorkloadIndexes(_maxSizeMb: number): Promise<string> {
    return JSON.stringify({
      note: 'For MySQL, use detect_index_misses which queries performance_schema for index usage data.',
      action: 'Call detect_index_misses to see unused indexes and FK columns without indexes.',
    }, null, 2);
  }

  async analyzeQueryIndexes(queries: string[], _maxSizeMb: number): Promise<string> {
    const results = await Promise.all(queries.map(q => mysqlExplain(this.pool, q, false)));
    return JSON.stringify({ plans: results.map(r => JSON.parse(r)) }, null, 2);
  }

  async analyzeTableBloat(): Promise<string> {
    return JSON.stringify({
      not_supported: 'MySQL/InnoDB does not accumulate dead tuple bloat the same way PostgreSQL does.',
      alternative: 'Use analyze_health with health_type:"tables" to see table and index sizes.',
    }, null, 2);
  }

  async close() {
    await this.pool.end();
  }
}
