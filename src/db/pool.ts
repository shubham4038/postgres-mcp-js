import pg from 'pg';
import * as dotenv from 'dotenv';

dotenv.config();

const { Pool } = pg;
type PgPool = InstanceType<typeof Pool>;

interface DatabaseEntry {
  name: string;
  pool: PgPool;
}

const databases = new Map<string, DatabaseEntry>();

export function initializePools(): void {
  const configs = [
    { urlEnv: 'DB_PRIMARY_URL',   nameEnv: 'DB_PRIMARY_NAME',   defaultName: 'primary'   },
    { urlEnv: 'DB_SECONDARY_URL', nameEnv: 'DB_SECONDARY_NAME', defaultName: 'secondary' },
    { urlEnv: 'DB_TERTIARY_URL',  nameEnv: 'DB_TERTIARY_NAME',  defaultName: 'tertiary'  },
  ];

  for (const cfg of configs) {
    const url = process.env[cfg.urlEnv];
    if (!url) continue;

    // Never log the URL — it contains credentials
    const name = (process.env[cfg.nameEnv] ?? cfg.defaultName).trim();
    const pool = new Pool({ connectionString: url, max: 10 });
    databases.set(name, { name, pool });
    process.stderr.write(`[postgres-mcp] Initialized database: "${name}"\n`);
  }

  if (databases.size === 0) {
    throw new Error(
      'No database configured. Copy .env.example to .env and set DB_PRIMARY_URL.',
    );
  }
}

export function getPool(dbName?: string): PgPool {
  if (!dbName) {
    const first = databases.values().next().value;
    if (!first) throw new Error('No databases initialized.');
    return first.pool;
  }
  const entry = databases.get(dbName);
  if (!entry) {
    const available = [...databases.keys()].join(', ');
    throw new Error(`Database "${dbName}" not configured. Available: ${available}`);
  }
  return entry.pool;
}

export function listDatabases(): string[] {
  return [...databases.keys()];
}

export async function closeAllPools(): Promise<void> {
  for (const [name, entry] of databases) {
    await entry.pool.end();
    process.stderr.write(`[postgres-mcp] Pool closed: "${name}"\n`);
  }
}
