#!/usr/bin/env node
import * as dotenv from 'dotenv';
dotenv.config();

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { initializePools, closeAllPools } from './db/pool.js';
import { createServer } from './server.js';

const accessMode = (process.env.ACCESS_MODE ?? 'restricted') as 'restricted' | 'unrestricted';

if (accessMode !== 'restricted' && accessMode !== 'unrestricted') {
  process.stderr.write(`[postgres-mcp] Invalid ACCESS_MODE "${accessMode}". Use "restricted" or "unrestricted".\n`);
  process.exit(1);
}

process.stderr.write(`[postgres-mcp] Starting in ${accessMode.toUpperCase()} mode\n`);

try {
  initializePools();
} catch (e) {
  process.stderr.write(`[postgres-mcp] Failed to initialize pools: ${(e as Error).message}\n`);
  process.exit(1);
}

const server = createServer(accessMode);
const transport = new StdioServerTransport();

async function shutdown() {
  process.stderr.write('[postgres-mcp] Shutting down...\n');
  await closeAllPools();
  process.exit(0);
}

process.on('SIGINT',  shutdown);
process.on('SIGTERM', shutdown);

await server.connect(transport);
process.stderr.write('[postgres-mcp] Ready — listening on stdio\n');
