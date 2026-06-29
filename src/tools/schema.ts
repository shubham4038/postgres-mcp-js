import type { Pool } from 'pg';
import { executeSafe } from '../db/safe-sql.js';

export async function listSchemas(pool: Pool): Promise<string> {
  const { rows } = await executeSafe(pool, `
    SELECT
      schema_name,
      schema_owner,
      CASE
        WHEN schema_name LIKE 'pg_%' THEN 'System'
        WHEN schema_name = 'information_schema' THEN 'System'
        ELSE 'User'
      END AS type
    FROM information_schema.schemata
    ORDER BY type DESC, schema_name
  `);
  return JSON.stringify(rows, null, 2);
}

export async function listObjects(
  pool: Pool,
  schemaName: string,
  objectType: 'table' | 'view' | 'sequence' | 'extension' = 'table',
): Promise<string> {
  let sql: string;

  if (objectType === 'table') {
    sql = `
      SELECT table_name, table_type,
             pg_size_pretty(pg_total_relation_size(quote_ident(table_schema)||'.'||quote_ident(table_name))) AS total_size
      FROM information_schema.tables
      WHERE table_schema = $1 AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `;
  } else if (objectType === 'view') {
    sql = `
      SELECT table_name AS view_name, view_definition
      FROM information_schema.views
      WHERE table_schema = $1
      ORDER BY table_name
    `;
  } else if (objectType === 'sequence') {
    sql = `
      SELECT sequence_name, data_type, start_value, minimum_value, maximum_value, increment
      FROM information_schema.sequences
      WHERE sequence_schema = $1
      ORDER BY sequence_name
    `;
  } else {
    sql = `
      SELECT e.extname AS extension_name, e.extversion AS version,
             n.nspname AS schema
      FROM pg_extension e
      JOIN pg_namespace n ON n.oid = e.extnamespace
      ORDER BY e.extname
    `;
    const { rows } = await executeSafe(pool, sql);
    return JSON.stringify(rows, null, 2);
  }

  const { rows } = await executeSafe(pool, sql, [schemaName]);
  return JSON.stringify(rows, null, 2);
}

export async function getObjectDetails(
  pool: Pool,
  schemaName: string,
  objectName: string,
  objectType: 'table' | 'view' | 'sequence' | 'extension' = 'table',
): Promise<string> {
  if (objectType === 'table' || objectType === 'view') {
    const [columns, constraints, indexes] = await Promise.all([
      executeSafe(pool, `
        SELECT column_name, ordinal_position, column_default, is_nullable,
               data_type, character_maximum_length, numeric_precision, numeric_scale
        FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2
        ORDER BY ordinal_position
      `, [schemaName, objectName]),

      executeSafe(pool, `
        SELECT tc.constraint_name, tc.constraint_type,
               string_agg(kcu.column_name, ', ' ORDER BY kcu.ordinal_position) AS columns,
               ccu.table_name AS foreign_table,
               ccu.column_name AS foreign_column
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
        LEFT JOIN information_schema.constraint_column_usage ccu
          ON ccu.constraint_name = tc.constraint_name
        WHERE tc.table_schema = $1 AND tc.table_name = $2
        GROUP BY tc.constraint_name, tc.constraint_type, ccu.table_name, ccu.column_name
        ORDER BY tc.constraint_type, tc.constraint_name
      `, [schemaName, objectName]),

      executeSafe(pool, `
        SELECT indexname,
               indexdef,
               pg_size_pretty(pg_relation_size(schemaname||'.'||indexname)) AS index_size
        FROM pg_indexes
        WHERE schemaname = $1 AND tablename = $2
        ORDER BY indexname
      `, [schemaName, objectName]),
    ]);

    return JSON.stringify(
      { columns: columns.rows, constraints: constraints.rows, indexes: indexes.rows },
      null,
      2,
    );
  }

  if (objectType === 'sequence') {
    const { rows } = await executeSafe(pool, `
      SELECT sequence_name, data_type, start_value, minimum_value, maximum_value,
             increment, cycle_option, last_value
      FROM information_schema.sequences
      LEFT JOIN pg_sequences ON sequencename = sequence_name AND schemaname = $1
      WHERE sequence_schema = $1 AND sequence_name = $2
    `, [schemaName, objectName]);
    return JSON.stringify(rows, null, 2);
  }

  const { rows } = await executeSafe(pool, `
    SELECT e.extname, e.extversion,
           e.extrelocatable,
           n.nspname AS schema,
           e.extconfig
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = $1
  `, [objectName]);
  return JSON.stringify(rows, null, 2);
}
