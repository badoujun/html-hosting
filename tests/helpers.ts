import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import type { FastifyInstance } from 'fastify';
import { BlobStore } from '../src/blobs.js';
import { ensureDataDir, loadConfig } from '../src/config.js';
import { createApp } from '../src/control-app.js';
import { openDatabase, type Db } from '../src/db.js';
import { SiteService } from '../src/service.js';
import { resolveToken } from '../src/token.js';

export const repoRoot = fileURLToPath(new URL('..', import.meta.url));
export const tsxLoaderUrl = pathToFileURL(
  join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs'),
).href;

const require = createRequire(import.meta.url);
const yazl = require('yazl') as {
  ZipFile: new () => {
    addBuffer(buffer: Buffer, path: string, options?: { compress?: boolean }): void;
    addEmptyDirectory(path: string): void;
    end(): void;
    outputStream: NodeJS.ReadableStream;
  };
};

export type TestStack = {
  dataDir: string;
  port: number;
  baseUrl: string;
  token: string;
  db: Db;
  blobs: BlobStore;
  service: SiteService;
  app: FastifyInstance;
  errors: string[];
  close(): Promise<void>;
};

const stacks: TestStack[] = [];

export async function closeAllStacks(): Promise<void> {
  while (stacks.length > 0) {
    const stack = stacks.pop();
    if (stack) await stack.close();
  }
}

export async function getFreePorts(count: number): Promise<number[]> {
  const servers: Server[] = [];
  for (let i = 0; i < count; i += 1) {
    const { promise, resolve, reject } = Promise.withResolvers<Server>();
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
    servers.push(await promise);
  }
  const ports = servers.map((server) => (server.address() as AddressInfo).port);
  await Promise.all(
    servers.map(async (server) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      server.close((error) => (error ? reject(error) : resolve()));
      await promise;
    }),
  );
  return ports;
}

export async function startStack(options: { token?: string; dataDir?: string } = {}): Promise<TestStack> {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'html-hosting-test-'));
  const [port] = await getFreePorts(1);
  const token = options.token ?? 'test-token';
  const baseUrl = `http://127.0.0.1:${port}`;

  const config = loadConfig({
    HOST: '127.0.0.1',
    PORT: String(port),
    PUBLIC_BASE_URL: baseUrl,
    DATA_DIR: dataDir,
    HOSTING_TOKEN: token,
  });
  await ensureDataDir(config.dataDir);
  const resolved = await resolveToken(config.dataDir, config.hostingToken);
  const db = openDatabase(config.dataDir);
  const blobs = new BlobStore(config.dataDir);
  const errors: string[] = [];
  const logger = {
    error: (...args: unknown[]) => {
      errors.push(args.map((value) => (value instanceof Error ? value.message : String(value))).join(' '));
    },
  };
  const service = new SiteService({
    db,
    blobs,
    publicBaseUrl: config.publicBaseUrl,
    logger,
  });
  await service.gc();
  const app = await createApp({
    service,
    blobs,
    token: resolved.token,
    logger,
    version: '1.0.0',
  });

  try {
    await app.listen({ host: '127.0.0.1', port });
  } catch (error) {
    await app.close().catch(() => undefined);
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }

  const stack: TestStack = {
    dataDir,
    port,
    baseUrl,
    token,
    db,
    blobs,
    service,
    app,
    errors,
    close: async () => {
      await app.close().catch(() => undefined);
      try {
        db.close();
      } catch {
        // Already closed.
      }
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
  stacks.push(stack);
  return stack;
}

export async function rawRequest(
  baseUrl: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  const url = new URL(baseUrl);
  const { promise, resolve, reject } = Promise.withResolvers<{
    status: number;
    headers: IncomingHttpHeaders;
    body: Buffer;
  }>();
  const req = httpRequest(
    {
      hostname: url.hostname,
      port: url.port,
      path,
      method: options.method ?? 'GET',
      headers: options.headers,
    },
    (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', reject);
    },
  );
  req.on('error', reject);
  if (options.body !== undefined) req.write(options.body);
  req.end();
  return promise;
}

export function makeZip(
  entries: Array<{ path: string; content: Buffer | string }>,
  options: { compress?: boolean } = {},
): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const zip = new yazl.ZipFile();
  for (const entry of entries) {
    zip.addBuffer(
      Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8'),
      entry.path,
      { compress: options.compress ?? false },
    );
  }
  zip.end();
  const chunks: Buffer[] = [];
  zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
  zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
  zip.outputStream.on('error', reject);
  return promise;
}

export function markZipEncrypted(zip: Buffer): Buffer {
  const out = Buffer.from(zip);
  for (let i = 0; i + 10 <= out.length; i += 1) {
    const signature = out.readUInt32LE(i);
    if (signature === 0x04034b50) {
      out.writeUInt16LE(out.readUInt16LE(i + 6) | 1, i + 6);
    } else if (signature === 0x02014b50) {
      out.writeUInt16LE(out.readUInt16LE(i + 8) | 1, i + 8);
    }
  }
  return out;
}

export type RpcToolResult = {
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
  tools?: Array<{ name?: string }>;
  serverInfo?: { name?: string; version?: string };
  [key: string]: unknown;
};

export type RpcEnvelope = {
  result?: RpcToolResult;
  error?: { code?: number; message?: string };
  [key: string]: unknown;
};

let rpcId = 1;

export async function mcpRpc(
  controlUrl: string,
  token: string | null,
  method: string,
  params: unknown,
): Promise<{ status: number; headers: Headers; json: RpcEnvelope | null; text: string }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${controlUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
  });
  const text = await response.text();
  let json: RpcEnvelope | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      json = parsed as RpcEnvelope;
    }
  } catch {
    // Non-JSON error body.
  }
  return { status: response.status, headers: response.headers, json, text };
}

export async function mcpTool(
  controlUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  status: number;
  result: RpcToolResult | undefined;
  isError: boolean;
  text: string;
  json: RpcEnvelope | null;
}> {
  const response = await mcpRpc(controlUrl, token, 'tools/call', {
    name,
    arguments: args,
  });
  const result = response.json?.result;
  const text = typeof result?.content?.[0]?.text === 'string' ? result.content[0].text : '';
  return {
    status: response.status,
    result,
    isError: Boolean(result?.isError),
    text,
    json: response.json,
  };
}

async function uploadTo(
  url: string,
  token: string | null,
  filename: string,
  content: Buffer | string,
  fields: Record<string, string> = {},
): Promise<Response> {
  const form = new FormData();
  const data = Buffer.isBuffer(content) ? new Uint8Array(content) : content;
  form.append('file', new Blob([data]), filename);
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, value);
  }
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return fetch(url, {
    method: 'POST',
    headers,
    body: form,
  });
}

export async function uploadFile(
  controlUrl: string,
  token: string | null,
  slug: string,
  filename: string,
  content: Buffer | string,
  fields: Record<string, string> = {},
): Promise<Response> {
  return uploadTo(
    `${controlUrl}/admin/api/sites/${encodeURIComponent(slug)}/publish`,
    token,
    filename,
    content,
    fields,
  );
}

export async function uploadNewFile(
  controlUrl: string,
  token: string | null,
  filename: string,
  content: Buffer | string,
  fields: Record<string, string> = {},
): Promise<Response> {
  return uploadTo(
    `${controlUrl}/admin/api/sites/publish`,
    token,
    filename,
    content,
    fields,
  );
}

export type ProcessHandle = {
  child: ChildProcess;
  getLogs(): string;
  waitForLog(regex: RegExp, timeoutMs?: number): Promise<RegExpExecArray>;
  waitForHttp(url: string, timeoutMs?: number): Promise<void>;
  waitExit(timeoutMs?: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stop(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
};

function processEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'HOSTING_TOKEN',
    'PORT',
    'PUBLIC_PORT',
    'CONTROL_PORT',
    'PUBLIC_BASE_URL',
    'DATA_DIR',
    'HOST',
  ]) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

export function launchMain(
  env: Record<string, string | undefined>,
  options: { cwd?: string; mainPath?: string } = {},
): ProcessHandle {
  const cwd = options.cwd ?? repoRoot;
  const mainPath = options.mainPath ?? join(cwd, 'src', 'main.ts');
  const child = spawn(process.execPath, ['--import', tsxLoaderUrl, mainPath], {
    cwd,
    env: processEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    logs += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    logs += chunk;
  });

  const exit = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  child.once('exit', (code, signal) => {
    exit.resolve({ code, signal });
  });
  child.once('error', (error) => {
    logs += `\n${error.message}`;
    exit.resolve({ code: 1, signal: null });
  });

  const waitForLog = async (regex: RegExp, timeoutMs = 15000): Promise<RegExpExecArray> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const match = regex.exec(logs);
      if (match) return match;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`process exited early with code=${child.exitCode} signal=${child.signalCode}\n${logs}`);
      }
      await sleep(25);
    }
    throw new Error(`timed out waiting for log ${regex}\n${logs}`);
  };

  const waitForHttp = async (url: string, timeoutMs = 15000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`process exited early with code=${child.exitCode} signal=${child.signalCode}\n${logs}`);
      }
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
        if (response.ok) {
          await response.arrayBuffer();
          return;
        }
      } catch {
        // Retry until ready.
      }
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${url}\n${logs}`);
  };

  const waitExit = async (timeoutMs = 15000) => {
    const result = await Promise.race([
      exit.promise,
      sleep(timeoutMs).then(() => {
        child.kill('SIGKILL');
        throw new Error(`process did not exit within ${timeoutMs}ms\n${logs}`);
      }),
    ]);
    return result;
  };

  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
    return waitExit();
  };

  return {
    child,
    getLogs: () => logs,
    waitForLog,
    waitForHttp,
    waitExit,
    stop,
  };
}

export async function runStartupFailure(
  env: Record<string, string | undefined>,
  options: { cwd?: string; mainPath?: string } = {},
): Promise<{ code: number | null; signal: NodeJS.Signals | null; logs: string }> {
  const handle = launchMain(env, options);
  const result = await handle.waitExit(15000);
  return { ...result, logs: handle.getLogs() };
}

export async function isPortFree(port: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const server = createNetServer();
  server.once('error', () => resolve(false));
  server.listen(port, '127.0.0.1', () => {
    server.close(() => resolve(true));
  });
  return promise;
}

export function createTempDir(prefix = 'html-hosting-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function createCopyWithoutAdmin(): string {
  const root = mkdtempSync(join(tmpdir(), 'html-hosting-no-admin-'));
  cpSync(join(repoRoot, 'src'), join(root, 'src'), { recursive: true });
  copyFileSync(join(repoRoot, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'), 'dir');
  return root;
}
