import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { BlobStore } from './blobs.js';
import { ensureDataDir, loadConfig } from './config.js';
import { createApp } from './control-app.js';
import { openDatabase } from './db.js';
import { SiteService } from './service.js';
import { resolveToken } from './token.js';

export async function main(): Promise<void> {
  const config = loadConfig(process.env);
  await ensureDataDir(config.dataDir);
  const resolved = await resolveToken(config.dataDir, config.hostingToken);

  if (resolved.fromEnvironment) {
    console.log('[startup] using HOSTING_TOKEN from environment');
  } else {
    console.log(`[startup] MCP/admin token: ${resolved.token}`);
  }

  const db = openDatabase(config.dataDir);
  let app: FastifyInstance | undefined;

  try {
    const blobs = new BlobStore(config.dataDir);
    const service = new SiteService({
      db,
      blobs,
      publicBaseUrl: config.publicBaseUrl,
    });

    await service.gc();

    app = await createApp({ service, blobs, token: resolved.token });
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    if (app) await app.close().catch(() => undefined);
    db.close();
    throw error;
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] received ${signal}`);
    let failed = false;
    try {
      await app.close();
    } catch (error) {
      failed = true;
      console.error('[shutdown] failed to close server', error);
    }
    try {
      db.close();
    } catch (error) {
      failed = true;
      console.error('[shutdown] failed to close database', error);
    }
    process.exitCode = failed ? 1 : 0;
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

const entry = process.argv[1];
if (entry && pathToFileURL(resolve(entry)).href === import.meta.url) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[startup] failed: ${message}`);
    process.exitCode = 1;
  });
}
