import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getAdapter, listAdapters } from './db/registry.js';

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

async function wrap(fn: () => Promise<string>) {
  try { return ok(await fn()); }
  catch (e) { return { content: [{ type: 'text' as const, text: JSON.stringify({ error: (e as Error).message }) }], isError: true }; }
}

const dbParam = z.string().optional()
  .describe('Database alias (e.g. "primary", "secondary", "tertiary"). Omit for the primary database. Call list_databases to see available aliases.');

export function createServer(accessMode: string): McpServer {
  const server = new McpServer({ name: 'postgres-mcp-js', version: '1.0.0' });

  // ── list_databases ──────────────────────────────────────────────────────────
  server.tool(
    'list_databases',
    'List all configured database aliases and their types (postgresql / mysql / mongodb). Use the alias in the "database" parameter of every other tool.',
    {},
    async () => ok(JSON.stringify({ databases: listAdapters() }, null, 2)),
  );

  // ── list_schemas ────────────────────────────────────────────────────────────
  server.tool('list_schemas', 'List all schemas (PostgreSQL/MySQL) or databases (MongoDB).',
    { database: dbParam },
    async ({ database }) => wrap(() => getAdapter(database).listSchemas()),
  );

  // ── list_objects ────────────────────────────────────────────────────────────
  server.tool('list_objects', 'List tables, views, sequences, or collections in a schema/database.',
    {
      schema_name: z.string().describe('Schema name (PostgreSQL/MySQL) or database name (MongoDB)'),
      object_type: z.enum(['table', 'view', 'sequence', 'collection']).optional().default('table'),
      database: dbParam,
    },
    async ({ schema_name, object_type, database }) =>
      wrap(() => getAdapter(database).listObjects(schema_name, object_type ?? 'table')),
  );

  // ── get_object_details ──────────────────────────────────────────────────────
  server.tool('get_object_details', 'Get columns, indexes, and constraints for a table, view, or collection.',
    {
      schema_name:  z.string().describe('Schema (PostgreSQL/MySQL) or database name (MongoDB)'),
      object_name:  z.string().describe('Table, view, or collection name'),
      object_type:  z.enum(['table', 'view', 'collection']).optional().default('table'),
      database:     dbParam,
    },
    async ({ schema_name, object_name, object_type, database }) =>
      wrap(() => getAdapter(database).getObjectDetails(schema_name, object_name, object_type ?? 'table')),
  );

  // ── execute_sql ─────────────────────────────────────────────────────────────
  server.tool('execute_sql',
    'Execute a query. ' +
    'PostgreSQL/MySQL: pass SQL string. ' +
    'MongoDB: pass JSON {"db":"mydb","collection":"users","filter":{...},"sort":{...},"limit":20}. ' +
    'In restricted mode PostgreSQL/MySQL are read-only.',
    { query: z.string().describe('SQL string or MongoDB JSON query'), database: dbParam },
    async ({ query, database }) => wrap(() => getAdapter(database).executeQuery(query)),
  );

  // ── explain_query ───────────────────────────────────────────────────────────
  server.tool('explain_query',
    'Get the query execution plan. ' +
    'PostgreSQL supports hypothetical_indexes (requires hypopg). ' +
    'MongoDB: pass query as JSON.',
    {
      query:   z.string().describe('SQL or MongoDB JSON query'),
      analyze: z.boolean().optional().default(false).describe('Run EXPLAIN ANALYZE / executionStats (executes the query)'),
      hypothetical_indexes: z.array(z.object({
        table:   z.string(),
        schema:  z.string().optional().default('public'),
        columns: z.array(z.string()),
        type:    z.enum(['btree','hash','gin','gist','brin']).optional().default('btree'),
      })).optional().default([]).describe('PostgreSQL only — hypothetical indexes to simulate via hypopg'),
      database: dbParam,
    },
    async ({ query, analyze, hypothetical_indexes, database }) =>
      wrap(() => getAdapter(database).explainQuery(query, analyze ?? false, hypothetical_indexes ?? [])),
  );

  // ── get_top_queries ─────────────────────────────────────────────────────────
  server.tool('get_top_queries',
    'Top queries by resource usage. PostgreSQL: pg_stat_statements. MySQL: performance_schema. MongoDB: system.profile.',
    {
      sort_by:  z.enum(['total_time','mean_time','resources']).optional().default('total_time'),
      limit:    z.number().int().min(1).max(100).optional().default(10),
      database: dbParam,
    },
    async ({ sort_by, limit, database }) =>
      wrap(() => getAdapter(database).getTopQueries(sort_by ?? 'total_time', limit ?? 10)),
  );

  // ── list_slow_queries ───────────────────────────────────────────────────────
  server.tool('list_slow_queries',
    'Slow queries across ALL configured databases simultaneously (PostgreSQL + MySQL + MongoDB). No "database" param — always fans out to all.',
    {
      threshold_ms: z.number().int().min(1).optional().default(1_000),
      limit:        z.number().int().min(1).max(100).optional().default(20),
    },
    async ({ threshold_ms, limit }) => {
      const allAdapters = listAdapters();
      const results = await Promise.allSettled(
        allAdapters.map(a => getAdapter(a.alias).listSlowQueries(threshold_ms ?? 1_000, limit ?? 20)),
      );
      const report = results.map((r, i) =>
        r.status === 'fulfilled' ? JSON.parse(r.value) : { database: allAdapters[i].alias, error: (r.reason as Error).message },
      );
      return ok(JSON.stringify({
        summary: { databases_queried: allAdapters.map(a => `${a.alias} (${a.dbType})`), threshold_ms },
        results: report,
      }, null, 2));
    },
  );

  // ── analyze_db_health ───────────────────────────────────────────────────────
  server.tool('analyze_db_health',
    'Health checks. PostgreSQL: index/connection/vacuum/sequence/replication/buffer/constraint/all. MySQL: connection/index/buffer/tables/slow_log/all. MongoDB: server/index/replication/all.',
    {
      health_type: z.string().optional().default('all').describe('Comma-separated checks or "all"'),
      database:    dbParam,
    },
    async ({ health_type, database }) =>
      wrap(() => getAdapter(database).analyzeHealth(health_type ?? 'all')),
  );

  // ── analyze_workload_indexes ────────────────────────────────────────────────
  server.tool('analyze_workload_indexes', 'Index recommendations from the query workload.',
    { max_index_size_mb: z.number().int().min(1).optional().default(10_000), database: dbParam },
    async ({ max_index_size_mb, database }) =>
      wrap(() => getAdapter(database).analyzeWorkloadIndexes(max_index_size_mb ?? 10_000)),
  );

  // ── analyze_query_indexes ───────────────────────────────────────────────────
  server.tool('analyze_query_indexes', 'Index recommendations for specific queries. Max 10.',
    {
      queries:           z.array(z.string()).max(10),
      max_index_size_mb: z.number().int().min(1).optional().default(10_000),
      database:          dbParam,
    },
    async ({ queries, max_index_size_mb, database }) =>
      wrap(() => getAdapter(database).analyzeQueryIndexes(queries, max_index_size_mb ?? 10_000)),
  );

  // ── detect_index_misses ─────────────────────────────────────────────────────
  server.tool('detect_index_misses', 'Detect missing indexes: sequential scan hotspots (PostgreSQL), FK columns without indexes, unused indexes.',
    { database: dbParam },
    async ({ database }) => wrap(() => getAdapter(database).detectIndexMisses()),
  );

  // ── analyze_locks ───────────────────────────────────────────────────────────
  server.tool('analyze_locks', 'Detect lock contention and blocking. Works across PostgreSQL, MySQL, and MongoDB.',
    { database: dbParam },
    async ({ database }) => wrap(() => getAdapter(database).analyzeLocks()),
  );

  // ── analyze_table_bloat ─────────────────────────────────────────────────────
  server.tool('analyze_table_bloat', 'Detect table and index bloat. PostgreSQL only — MySQL and MongoDB return a clear "not supported" message with alternatives.',
    { database: dbParam },
    async ({ database }) => wrap(() => getAdapter(database).analyzeTableBloat()),
  );

  return server;
}
