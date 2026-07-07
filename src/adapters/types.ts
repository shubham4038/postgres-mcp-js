// ─── Shared contract — the ONLY file all adapters import ─────────────────────
// No logic here. Only types and the interface every adapter must implement.

export type DbType = 'postgresql' | 'mysql' | 'mongodb';

export interface HypotheticalIndex {
  table: string;
  schema?: string;
  columns: string[];
  type?: 'btree' | 'hash' | 'gin' | 'gist' | 'brin';
}

export interface DatabaseAdapter {
  readonly dbType: DbType;
  readonly alias: string;

  // ── Schema inspection ────────────────────────────────────────────────────
  listSchemas(): Promise<string>;
  listObjects(schemaOrDb: string, objectType: string): Promise<string>;
  getObjectDetails(schemaOrDb: string, objectName: string, objectType: string): Promise<string>;

  // ── Query execution ──────────────────────────────────────────────────────
  executeQuery(query: string): Promise<string>;
  explainQuery(query: string, analyze: boolean, hypotheticalIndexes: HypotheticalIndex[]): Promise<string>;

  // ── Performance ──────────────────────────────────────────────────────────
  getTopQueries(sortBy: string, limit: number): Promise<string>;
  listSlowQueries(thresholdMs: number, limit: number): Promise<string>;

  // ── Health ───────────────────────────────────────────────────────────────
  analyzeHealth(healthType: string): Promise<string>;

  // ── Index analysis ───────────────────────────────────────────────────────
  detectIndexMisses(): Promise<string>;
  analyzeWorkloadIndexes(maxSizeMb: number): Promise<string>;
  analyzeQueryIndexes(queries: string[], maxSizeMb: number): Promise<string>;

  // ── Diagnostics ──────────────────────────────────────────────────────────
  analyzeLocks(): Promise<string>;
  analyzeTableBloat(): Promise<string>;   // PostgreSQL only — others return a clear "not supported" message

  // ── Lifecycle ────────────────────────────────────────────────────────────
  close(): Promise<void>;
}
