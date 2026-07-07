// ─── Adapter Registry ─────────────────────────────────────────────────────────
// The ONLY place in the codebase that imports all three adapters.
// Detects DB type from URL prefix and creates the right adapter.
// Everything else only sees DatabaseAdapter — it never knows which DB it is.
import * as dotenv from 'dotenv';
dotenv.config();

import type { DatabaseAdapter } from '../adapters/types.js';
import { PostgreSQLAdapter } from '../adapters/postgres/adapter.js';
import { MySQLAdapter }      from '../adapters/mysql/adapter.js';
import { MongoDBAdapter }    from '../adapters/mongodb/adapter.js';

type DbType = 'postgresql' | 'mysql' | 'mongodb';

function detectDbType(url: string): DbType {
  if (url.startsWith('postgresql://') || url.startsWith('postgres://'))   return 'postgresql';
  if (url.startsWith('mysql://') || url.startsWith('mysql2://'))          return 'mysql';
  if (url.startsWith('mongodb://') || url.startsWith('mongodb+srv://'))   return 'mongodb';
  throw new Error(
    `Cannot detect database type from URL prefix. ` +
    `Use postgresql://, mysql://, or mongodb://`,
  );
}

const adapters = new Map<string, DatabaseAdapter>();

export async function initializeAdapters(accessMode = 'restricted'): Promise<void> {
  const configs = [
    { urlEnv: 'DB_PRIMARY_URL',   nameEnv: 'DB_PRIMARY_NAME',   defaultName: 'primary'   },
    { urlEnv: 'DB_SECONDARY_URL', nameEnv: 'DB_SECONDARY_NAME', defaultName: 'secondary' },
    { urlEnv: 'DB_TERTIARY_URL',  nameEnv: 'DB_TERTIARY_NAME',  defaultName: 'tertiary'  },
  ];

  for (const cfg of configs) {
    const url = process.env[cfg.urlEnv];
    if (!url) continue;

    const name   = (process.env[cfg.nameEnv] ?? cfg.defaultName).trim();
    const dbType = detectDbType(url);

    let adapter: DatabaseAdapter;

    // Credentials stay here — never logged, never passed to tool results
    if (dbType === 'postgresql') {
      adapter = new PostgreSQLAdapter(url, name, accessMode);
    } else if (dbType === 'mysql') {
      adapter = new MySQLAdapter(url, name);
    } else {
      adapter = await MongoDBAdapter.create(url, name);
    }

    adapters.set(name, adapter);
    process.stderr.write(`[mcp] Initialized ${dbType} database: "${name}"\n`);
  }

  if (adapters.size === 0) {
    throw new Error('No database configured. Set DB_PRIMARY_URL (postgresql://, mysql://, or mongodb://).');
  }
}

export function getAdapter(name?: string): DatabaseAdapter {
  if (!name) {
    const first = adapters.values().next().value;
    if (!first) throw new Error('No adapters initialized.');
    return first;
  }
  const adapter = adapters.get(name);
  if (!adapter) {
    const available = [...adapters.keys()].join(', ');
    throw new Error(`Database "${name}" not configured. Available: ${available}`);
  }
  return adapter;
}

export function listAdapters(): Array<{ alias: string; dbType: string }> {
  return [...adapters.values()].map(a => ({ alias: a.alias, dbType: a.dbType }));
}

export async function closeAllAdapters(): Promise<void> {
  for (const [name, adapter] of adapters) {
    await adapter.close();
    process.stderr.write(`[mcp] Closed: "${name}"\n`);
  }
}
