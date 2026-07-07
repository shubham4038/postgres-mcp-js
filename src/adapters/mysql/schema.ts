// ─── MySQL — Schema inspection ────────────────────────────────────────────────
import type { Pool } from 'mysql2/promise';

export async function listSchemas(pool: Pool): Promise<string> {
  const [rows] = await pool.query(`
    SELECT
      schema_name,
      default_character_set_name AS charset,
      default_collation_name     AS collation,
      CASE
        WHEN schema_name IN ('mysql','performance_schema','information_schema','sys')
        THEN 'System' ELSE 'User'
      END AS type
    FROM information_schema.schemata
    ORDER BY type DESC, schema_name
  `);
  return JSON.stringify(rows, null, 2);
}

export async function listObjects(pool: Pool, schemaName: string, objectType: string): Promise<string> {
  if (objectType === 'view') {
    const [rows] = await pool.query(`
      SELECT table_name AS view_name, view_definition
      FROM information_schema.views
      WHERE table_schema = ?
      ORDER BY table_name
    `, [schemaName]);
    return JSON.stringify(rows, null, 2);
  }

  const [rows] = await pool.query(`
    SELECT
      table_name,
      table_type,
      engine,
      table_rows                               AS estimated_rows,
      ROUND((data_length)  / 1024 / 1024, 2)  AS data_mb,
      ROUND((index_length) / 1024 / 1024, 2)  AS index_mb,
      create_time,
      update_time
    FROM information_schema.tables
    WHERE table_schema = ?
      AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `, [schemaName]);
  return JSON.stringify(rows, null, 2);
}

export async function getObjectDetails(pool: Pool, schemaName: string, objectName: string): Promise<string> {
  const [columns] = await pool.query(`
    SELECT column_name, ordinal_position, column_default, is_nullable,
           data_type, character_maximum_length, numeric_precision, numeric_scale,
           column_type, column_key, extra
    FROM information_schema.columns
    WHERE table_schema = ? AND table_name = ?
    ORDER BY ordinal_position
  `, [schemaName, objectName]);

  const [constraints] = await pool.query(`
    SELECT constraint_name, constraint_type
    FROM information_schema.table_constraints
    WHERE table_schema = ? AND table_name = ?
    ORDER BY constraint_type, constraint_name
  `, [schemaName, objectName]);

  const [indexes] = await pool.query(`
    SELECT index_name, column_name, non_unique, index_type, cardinality, seq_in_index
    FROM information_schema.statistics
    WHERE table_schema = ? AND table_name = ?
    ORDER BY index_name, seq_in_index
  `, [schemaName, objectName]);

  return JSON.stringify({ columns, constraints, indexes }, null, 2);
}
