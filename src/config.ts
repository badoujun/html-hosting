import { access, mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export type Config = {
  host: string;
  publicPort: number;
  controlPort: number;
  dataDir: string;
  publicBaseUrl: string;
  hostingToken?: string;
};

function parsePort(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return value;
}

function parsePublicBaseUrl(raw: string): string {
  if (raw !== raw.trim() || /\s/.test(raw)) {
    throw new Error('PUBLIC_BASE_URL must not contain whitespace');
  }
  if (raw.includes('?') || raw.includes('#')) {
    throw new Error('PUBLIC_BASE_URL must not contain a query string or fragment');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('PUBLIC_BASE_URL must be an absolute http or https URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('PUBLIC_BASE_URL must use http or https');
  }
  if (!url.hostname) {
    throw new Error('PUBLIC_BASE_URL must include a hostname');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('PUBLIC_BASE_URL must not include credentials');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error('PUBLIC_BASE_URL must not include a path');
  }
  if (url.origin === 'null') {
    throw new Error('PUBLIC_BASE_URL must be a valid origin');
  }
  return url.origin;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const host = env.HOST && env.HOST.length > 0 ? env.HOST : '0.0.0.0';
  const publicPort = parsePort('PUBLIC_PORT', env.PUBLIC_PORT, 8080);
  const controlPort = parsePort('CONTROL_PORT', env.CONTROL_PORT, 8081);
  if (publicPort === controlPort) {
    throw new Error('PUBLIC_PORT and CONTROL_PORT must be different');
  }

  const dataDir = env.DATA_DIR && env.DATA_DIR.length > 0 ? env.DATA_DIR : './data';
  const publicBaseUrl = parsePublicBaseUrl(
    env.PUBLIC_BASE_URL && env.PUBLIC_BASE_URL.length > 0
      ? env.PUBLIC_BASE_URL
      : `http://localhost:${publicPort}`,
  );

  let hostingToken: string | undefined;
  if (env.HOSTING_TOKEN !== undefined) {
    if (env.HOSTING_TOKEN.length === 0 || !/^[\x21-\x7e]+$/.test(env.HOSTING_TOKEN)) {
      throw new Error('HOSTING_TOKEN must be non-empty visible ASCII without whitespace');
    }
    hostingToken = env.HOSTING_TOKEN;
  }

  return { host, publicPort, controlPort, dataDir, publicBaseUrl, hostingToken };
}

export async function ensureDataDir(dataDir: string): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const info = await stat(dataDir);
  if (!info.isDirectory()) {
    throw new Error(`DATA_DIR is not a directory: ${dataDir}`);
  }
  await access(dataDir, constants.R_OK | constants.W_OK | constants.X_OK);
  const probe = join(dataDir, `.write-test-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(probe, '', { flag: 'wx', mode: 0o600 });
  } finally {
    await unlink(probe).catch(() => undefined);
  }
}
