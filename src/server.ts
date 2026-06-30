import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getPool, listDatabases } from './db/pool.js';
import { executeSafe, executeUnrestricted } from './db/safe-sql.js';
import { listSchemas, listObjects, getObjectDetails } from './tools/schema.js';
import { analyzeDbHealth } from './tools/health.js';
import { getTopQueries } from './tools/queries.js';
import { explainQuery } from './tools/explain.js';
import { analyzeWorkloadIndexes, analyzeQueryIndexes } from './tools/index-analysis.js';
import { detectIndexMisses } from './tools/index-miss.js';
import { analyzeLocks } from './tools/locks.js';
import { analyzeTableBloat } from './tools/bloat.js';
import { listSlowQueries } from './tools/slow-queries.js';

type AccessMode = 'restricted' | 'unrestricted';

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function err(message: string) {
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }], isError: true };
}

async function wrap(fn: () => Promise<string>) {
  try {
    return ok(await fn());
  } catch (e) {
    return err((e as Error).message);
  }
}

// ── Shared parameter schemas ──────────────────────────────────────────────────
const dbParam = z.string()
  .optional()
  .describe('Database alias to query. Omit to use the primary database.');

// ── Server factory ────────────────────────────────────────────────────────────
export function createServer(accessMode: AccessMode): McpServer {
  const server = new McpServer({
    name: 'postgres-mcp-js',
    version: '1.0.0',
  });

  // ── list_databases ──────────────────────────────────────────────────────────
  // Lets the LLM know which DB aliases are available — credentials never exposed
  server.tool(
    'list_databases',
    'List configured database aliases. Use the returned names in the "database" parameter of other tools.',
    {},
    async () => ok(JSON.stringify({ databases: listDatabases() }, null, 2)),
  );

  // ── list_schemas ────────────────────────────────────────────────────────────
  server.tool(
    'list_schemas',
    'List all schemas in the database.',
    { database: dbParam },
    async ({ database }) => wrap(() => listSchemas(getPool(database))),
  );

  // ── list_objects ────────────────────────────────────────────────────────────
  server.tool(
    'list_objects',
    'List tables, views, sequences, or extensions in a schema.',
    {
      schema_name: z.string().describe('Target schema name'),
      object_type: z.enum(['table', 'view', 'sequence', 'extension'])
        .optional()
        .default('table')
        .describe('Type of objects to list'),
      database: dbParam,
    },
    async ({ schema_name, object_type, database }) =>
      wrap(() => listObjects(getPool(database), schema_name, object_type ?? 'table')),
  );

  // ── get_object_details ──────────────────────────────────────────────────────
  server.tool(
    'get_object_details',
    'Get columns, constraints, and indexes for a table or view.',
    {
      schema_name:  z.string().describe('Schema name'),
      object_name:  z.string().describe('Table, view, sequence, or extension name'),
      object_type:  z.enum(['table', 'view', 'sequence', 'extension']).optional().default('table'),
      database:     dbParam,
    },
    async ({ schema_name, object_name, object_type, database }) =>
      wrap(() => getObjectDetails(getPool(database), schema_name, object_name, object_type ?? 'table')),
  );

  // ── execute_sql ─────────────────────────────────────────────────────────────
  if (accessMode === 'unrestricted') {
    server.tool(
      'execute_sql',
      'Execute any SQL statement (unrestricted mode — development only).',
      {
        sql:      z.string().describe('SQL to execute'),
        database: dbParam,
      },
      async ({ sql, database }) =>
        wrap(async () => {
          const { rows } = await executeUnrestricted(getPool(database), sql);
          return JSON.stringify(rows, null, 2);
        }),
    );
  } else {
    server.tool(
      'execute_sql',
      'Execute a read-only SQL query (SELECT, EXPLAIN, SHOW, WITH). ' +
      'Write operations are blocked. Max execution time: 30 seconds.',
      {
        sql:      z.string().describe('Read-only SQL query'),
        database: dbParam,
      },
      async ({ sql, database }) =>
        wrap(async () => {
          const { rows } = await executeSafe(getPool(database), sql);
          return JSON.stringify(rows, null, 2);
        }),
    );
  }

  // ── explain_query ───────────────────────────────────────────────────────────
  server.tool(
    'explain_query',
    'Get the query execution plan. Supports hypothetical index simulation (requires hypopg extension).',
    {
      sql: z.string().describe('SQL query to explain'),
      analyze: z.boolean().optional().default(false)
        .describe('Run EXPLAIN ANALYZE (executes the query — use with care on write queries in unrestricted mode)'),
      hypothetical_indexes: z.array(z.object({
        table:   z.string().describe('Table name'),
        schema:  z.string().optional().default('public'),
        columns: z.array(z.string()).describe('Columns to include in the index'),
        type:    z.enum(['btree', 'hash', 'gin', 'gist', 'brin']).optional().default('btree'),
      })).optional().default([])
        .describe('Hypothetical indexes to simulate (requires hypopg extension)'),
      database: dbParam,
    },
    async ({ sql, analyze, hypothetical_indexes, database }) =>
      wrap(() => explainQuery(
        getPool(database),
        sql,
        analyze ?? false,
        hypothetical_indexes ?? [],
      )),
  );

  // ── get_top_queries ─────────────────────────────────────────────────────────
  server.tool(
    'get_top_queries',
    'Report the slowest or most resource-intensive queries using pg_stat_statements.',
    {
      sort_by: z.enum(['total_time', 'mean_time', 'resources'])
        .optional().default('resources')
        .describe('"resources" = combined CPU + I/O; "total_time" = cumulative; "mean_time" = per execution'),
      limit:    z.number().int().min(1).max(50).optional().default(10),
      database: dbParam,
    },
    async ({ sort_by, limit, database }) =>
      wrap(() => getTopQueries(getPool(database), sort_by ?? 'resources', limit ?? 10)),
  );

  // ── analyze_db_health ───────────────────────────────────────────────────────
  server.tool(
    'analyze_db_health',
    'Run comprehensive database health checks across multiple dimensions.',
    {
      health_type: z.enum(['index', 'connection', 'vacuum', 'sequence', 'replication', 'buffer', 'constraint', 'all'])
        .optional().default('all')
        .describe('Which health check(s) to run. "all" runs everything.'),
      database: dbParam,
    },
    async ({ health_type, database }) =>
      wrap(() => analyzeDbHealth(getPool(database), health_type ?? 'all')),
  );

  // ── analyze_workload_indexes ────────────────────────────────────────────────
  server.tool(
    'analyze_workload_indexes',
    'Analyze query workload from pg_stat_statements and recommend missing indexes.',
    {
      max_index_size_mb: z.number().int().min(1).optional().default(10_000)
        .describe('Maximum index size budget in MB'),
      database: dbParam,
    },
    async ({ max_index_size_mb, database }) =>
      wrap(() => analyzeWorkloadIndexes(getPool(database), max_index_size_mb ?? 10_000)),
  );

  // ── analyze_query_indexes ───────────────────────────────────────────────────
  server.tool(
    'analyze_query_indexes',
    'Analyze specific SQL queries and identify missing indexes. Maximum 10 queries.',
    {
      queries:           z.array(z.string()).max(10).describe('List of SQL queries to analyze'),
      max_index_size_mb: z.number().int().min(1).optional().default(10_000),
      database:          dbParam,
    },
    async ({ queries, max_index_size_mb, database }) =>
      wrap(() => analyzeQueryIndexes(getPool(database), queries, max_index_size_mb ?? 10_000)),
  );

  // ── detect_index_misses ─────────────────────────────────────────────────────
  server.tool(
    'detect_index_misses',
    'Detect tables likely suffering from missing indexes: seq-scan dominance, FK columns without indexes, under-indexed hot tables.',
    { database: dbParam },
    async ({ database }) => wrap(() => detectIndexMisses(getPool(database))),
  );

  // ── analyze_locks ───────────────────────────────────────────────────────────
  server.tool(
    'analyze_locks',
    'Detect lock contention: blocking chains, long-running queries, idle-in-transaction sessions.',
    { database: dbParam },
    async ({ database }) => wrap(() => analyzeLocks(getPool(database))),
  );

  // ── analyze_table_bloat ─────────────────────────────────────────────────────
  server.tool(
    'analyze_table_bloat',
    'Detect table and index bloat from dead tuples. Returns vacuum recommendations.',
    { database: dbParam },
    async ({ database }) => wrap(() => analyzeTableBloat(getPool(database))),
  );

  // ── list_slow_queries ───────────────────────────────────────────────────────
  server.tool(
    'list_slow_queries',
    'List slow queries across ALL configured databases (primary, secondary, tertiary) in a single call. ' +
    'Returns both historical slow queries from pg_stat_statements and any queries currently running beyond the threshold.',
    {
      threshold_ms: z.number().int().min(1).optional().default(1_000)
        .describe('Minimum mean execution time in milliseconds to consider a query slow. Default: 1000ms (1 second)'),
      limit: z.number().int().min(1).max(100).optional().default(20)
        .describe('Maximum number of slow queries to return per database. Default: 20'),
    },
    async ({ threshold_ms, limit }) =>
      wrap(() => listSlowQueries(threshold_ms ?? 1_000, limit ?? 20)),
  );

  return server;
}
