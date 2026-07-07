// ─── PostgreSQL Adapter ───────────────────────────────────────────────────────
// Delegates to the existing src/tools/* implementations.
// Does NOT import anything from mysql/ or mongodb/.
import pg from 'pg';
import { DatabaseAdapter, HypotheticalIndex } from '../types.js';
import { listSchemas, listObjects, getObjectDetails } from '../../tools/schema.js';
import { analyzeDbHealth } from '../../tools/health.js';
import { getTopQueries } from '../../tools/queries.js';
import { explainQuery as pgExplainQuery } from '../../tools/explain.js';
import { analyzeWorkloadIndexes, analyzeQueryIndexes } from '../../tools/index-analysis.js';
import { detectIndexMisses } from '../../tools/index-miss.js';
import { analyzeLocks } from '../../tools/locks.js';
import { analyzeTableBloat } from '../../tools/bloat.js';
import { executeSafe, executeUnrestricted } from '../../db/safe-sql.js';
import { listSlowQueries as pgSlowQueries } from '../../tools/slow-queries.js';

const { Pool } = pg;
type PgPool = InstanceType<typeof Pool>;

export class PostgreSQLAdapter implements DatabaseAdapter {
  readonly dbType = 'postgresql' as const;
  readonly alias: string;

  private pool: PgPool;
  private accessMode: string;

  constructor(url: string, alias: string, accessMode = 'restricted') {
    this.pool = new Pool({ connectionString: url, max: 10 });
    this.alias = alias;
    this.accessMode = accessMode;
  }

  listSchemas()                                            { return listSchemas(this.pool); }
  listObjects(schema: string, type: string)                { return listObjects(this.pool, schema, type as any); }
  getObjectDetails(schema: string, name: string, type: string) { return getObjectDetails(this.pool, schema, name, type as any); }

  async executeQuery(query: string) {
    const exec = this.accessMode === 'unrestricted' ? executeUnrestricted : executeSafe;
    const { rows } = await exec(this.pool, query);
    return JSON.stringify(rows, null, 2);
  }

  explainQuery(query: string, analyze: boolean, hypotheticalIndexes: HypotheticalIndex[]) {
    return pgExplainQuery(this.pool, query, analyze, hypotheticalIndexes);
  }

  getTopQueries(sortBy: string, limit: number)            { return getTopQueries(this.pool, sortBy as any, limit); }
  analyzeHealth(healthType: string)                        { return analyzeDbHealth(this.pool, healthType as any); }
  detectIndexMisses()                                      { return detectIndexMisses(this.pool); }
  analyzeWorkloadIndexes(maxSizeMb: number)               { return analyzeWorkloadIndexes(this.pool, maxSizeMb); }
  analyzeQueryIndexes(queries: string[], maxSizeMb: number) { return analyzeQueryIndexes(this.pool, queries, maxSizeMb); }
  analyzeLocks()                                           { return analyzeLocks(this.pool); }
  analyzeTableBloat()                                      { return analyzeTableBloat(this.pool); }

  async listSlowQueries(thresholdMs: number, limit: number): Promise<string> {
    // pgSlowQueries queries all configured PG pools; here we return just this one
    const result = await pgSlowQueries(thresholdMs, limit);
    return result;
  }

  async close() {
    await this.pool.end();
  }
}
