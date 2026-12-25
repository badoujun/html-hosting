import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCopyWithoutAdmin,
  createTempDir,
  getFreePorts,
  isPortFree,
  launchMain,
  runStartupFailure,
  type ProcessHandle,
} from './helpers.js';

const handles: ProcessHandle[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (handles.length > 0) {
    const handle = handles.pop();
    if (handle) await handle.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function trackTemp(prefix: string): string {
  const dir = createTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function trackHandle(handle: ProcessHandle): ProcessHandle {
  handles.push(handle);
  return handle;
}

describe('token lifecycle', () => {
  it('generates a 0600 token file, reuses it on restart, and honors HOSTING_TOKEN without logging it', async () => {
    const dataDir = trackTemp('html-hosting-token-');

    let [publicPort, controlPort] = await getFreePorts(2);
    let publicUrl = `http://127.0.0.1:${publicPort}`;
    let controlUrl = `http://127.0.0.1:${controlPort}`;
    let handle = trackHandle(
      launchMain({
        PUBLIC_PORT: String(publicPort),
        CONTROL_PORT: String(controlPort),
        PUBLIC_BASE_URL: publicUrl,
        DATA_DIR: dataDir,
        HOST: '127.0.0.1',
      }),
    );
    const firstLog = await handle.waitForLog(/\[startup\] MCP\/admin token: (\S+)/);
    const token = firstLog[1];
    expect(token).toBeTruthy();
    await handle.waitForHttp(`${controlUrl}/healthz`);

    const tokenPath = join(dataDir, 'token');
    expect(existsSync(tokenPath)).toBe(true);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(tokenPath, 'utf8')).toBe(token);

    let response = await fetch(`${controlUrl}/admin/api/sites`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    let exit = await handle.stop();
    expect(exit.code).toBe(0);
    handles.splice(handles.indexOf(handle), 1);

    [publicPort, controlPort] = await getFreePorts(2);
    publicUrl = `http://127.0.0.1:${publicPort}`;
    controlUrl = `http://127.0.0.1:${controlPort}`;
    handle = trackHandle(
      launchMain({
        PUBLIC_PORT: String(publicPort),
        CONTROL_PORT: String(controlPort),
        PUBLIC_BASE_URL: publicUrl,
        DATA_DIR: dataDir,
        HOST: '127.0.0.1',
      }),
    );
    const secondLog = await handle.waitForLog(/\[startup\] MCP\/admin token: (\S+)/);
    expect(secondLog[1]).toBe(token);
    await handle.waitForHttp(`${controlUrl}/healthz`);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    exit = await handle.stop();
    expect(exit.code).toBe(0);
    handles.splice(handles.indexOf(handle), 1);

    const envToken = 'env-token-visible-ascii';
    const before = readFileSync(tokenPath, 'utf8');
    [publicPort, controlPort] = await getFreePorts(2);
    publicUrl = `http://127.0.0.1:${publicPort}`;
    controlUrl = `http://127.0.0.1:${controlPort}`;
    handle = trackHandle(
      launchMain({
        HOSTING_TOKEN: envToken,
        PUBLIC_PORT: String(publicPort),
        CONTROL_PORT: String(controlPort),
        PUBLIC_BASE_URL: publicUrl,
        DATA_DIR: dataDir,
        HOST: '127.0.0.1',
      }),
    );
    await handle.waitForHttp(`${controlUrl}/healthz`);
    expect(handle.getLogs()).toContain('[startup] using HOSTING_TOKEN from environment');
    expect(handle.getLogs()).not.toContain(envToken);
    expect(handle.getLogs()).not.toContain(token);
    expect(readFileSync(tokenPath, 'utf8')).toBe(before);

    response = await fetch(`${controlUrl}/admin/api/sites`, {
      headers: { authorization: `Bearer ${envToken}` },
    });
    expect(response.status).toBe(200);
    response = await fetch(`${controlUrl}/admin/api/sites`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(401);
    exit = await handle.stop();
    expect(exit.code).toBe(0);
    handles.splice(handles.indexOf(handle), 1);

    const freshDir = trackTemp('html-hosting-env-');
    [publicPort, controlPort] = await getFreePorts(2);
    publicUrl = `http://127.0.0.1:${publicPort}`;
    controlUrl = `http://127.0.0.1:${controlPort}`;
    handle = trackHandle(
      launchMain({
        HOSTING_TOKEN: envToken,
        PUBLIC_PORT: String(publicPort),
        CONTROL_PORT: String(controlPort),
        PUBLIC_BASE_URL: publicUrl,
        DATA_DIR: freshDir,
        HOST: '127.0.0.1',
      }),
    );
    await handle.waitForHttp(`${controlUrl}/healthz`);
    expect(existsSync(join(freshDir, 'token'))).toBe(false);
    exit = await handle.stop();
    expect(exit.code).toBe(0);
    handles.splice(handles.indexOf(handle), 1);
  });

  it('enforces 0600 permissions on an existing token file', async () => {
    const dataDir = trackTemp('html-hosting-token-mode-');
    const tokenPath = join(dataDir, 'token');
    writeFileSync(tokenPath, 'preexisting-token', { mode: 0o644 });
    expect(statSync(tokenPath).mode & 0o777).toBe(0o644);

    const [publicPort, controlPort] = await getFreePorts(2);
    const handle = trackHandle(
      launchMain({
        PUBLIC_PORT: String(publicPort),
        CONTROL_PORT: String(controlPort),
        PUBLIC_BASE_URL: `http://127.0.0.1:${publicPort}`,
        DATA_DIR: dataDir,
        HOST: '127.0.0.1',
      }),
    );
    const log = await handle.waitForLog(/\[startup\] MCP\/admin token: (\S+)/);
    expect(log[1]).toBe('preexisting-token');
    await handle.waitForHttp(
      `http://127.0.0.1:${controlPort}/healthz`,
    );
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    const exit = await handle.stop();
    expect(exit.code).toBe(0);
    handles.splice(handles.indexOf(handle), 1);
  });
});

describe('startup failure paths', () => {
  it('exits non-zero for invalid ports, base URL and token', async () => {
    const dataDir = trackTemp('html-hosting-fail-');
    const [p1, p2] = await getFreePorts(2);
    const cases: Array<{ name: string; env: Record<string, string> }> = [
      {
        name: 'same ports',
        env: {
          PUBLIC_PORT: String(p1),
          CONTROL_PORT: String(p1),
          DATA_DIR: dataDir,
          HOSTING_TOKEN: 't',
        },
      },
      {
        name: 'port out of range',
        env: {
          PUBLIC_PORT: '70000',
          CONTROL_PORT: String(p2),
          DATA_DIR: dataDir,
          HOSTING_TOKEN: 't',
        },
      },
      {
        name: 'base url with path',
        env: {
          PUBLIC_PORT: String(p1),
          CONTROL_PORT: String(p2),
          PUBLIC_BASE_URL: `http://127.0.0.1:${p1}/path`,
          DATA_DIR: dataDir,
          HOSTING_TOKEN: 't',
        },
      },
      {
        name: 'token with whitespace',
        env: {
          PUBLIC_PORT: String(p1),
          CONTROL_PORT: String(p2),
          DATA_DIR: dataDir,
          HOSTING_TOKEN: 'bad token',
        },
      },
      {
        name: 'empty token',
        env: {
          PUBLIC_PORT: String(p1),
          CONTROL_PORT: String(p2),
          DATA_DIR: dataDir,
          HOSTING_TOKEN: '',
        },
      },
    ];

    for (const testCase of cases) {
      const result = await runStartupFailure(testCase.env);
      expect(result.code, testCase.name).not.toBe(0);
      expect(result.logs, testCase.name).toContain('[startup] failed:');
      expect(await isPortFree(p1), testCase.name).toBe(true);
      expect(await isPortFree(p2), testCase.name).toBe(true);
    }
  });

  it('exits non-zero without listeners when public/admin is missing', async () => {
    const root = createCopyWithoutAdmin();
    tempDirs.push(root);
    const [publicPort, controlPort] = await getFreePorts(2);
    const result = await runStartupFailure(
      {
        HOSTING_TOKEN: 'missing-admin-token',
        PUBLIC_PORT: String(publicPort),
        CONTROL_PORT: String(controlPort),
        PUBLIC_BASE_URL: `http://127.0.0.1:${publicPort}`,
        DATA_DIR: join(root, 'data'),
      },
      { cwd: root, mainPath: join(root, 'src', 'main.ts') },
    );
    expect(result.code).not.toBe(0);
    expect(result.logs).toContain('missing admin asset');
    expect(result.logs).toContain(join(root, 'public', 'admin', 'index.html'));
    expect(await isPortFree(publicPort)).toBe(true);
    expect(await isPortFree(controlPort)).toBe(true);
  });

  it('closes the public listener when the control port cannot bind', async () => {
    const dataDir = trackTemp('html-hosting-bind-fail-');
    const [publicPort, controlPort] = await getFreePorts(2);
    const blocker = createNetServer();
    const listening = Promise.withResolvers<void>();
    blocker.once('error', (error) => listening.reject(error));
    blocker.listen(controlPort, '127.0.0.1', () => listening.resolve());
    await listening.promise;

    try {
      const result = await runStartupFailure({
        HOSTING_TOKEN: 't',
        PUBLIC_PORT: String(publicPort),
        CONTROL_PORT: String(controlPort),
        PUBLIC_BASE_URL: `http://127.0.0.1:${publicPort}`,
        DATA_DIR: dataDir,
      });
      expect(result.code).not.toBe(0);
      expect(result.logs).toContain('[startup] failed:');
      expect(await isPortFree(publicPort)).toBe(true);
    } finally {
      const closed = Promise.withResolvers<void>();
      blocker.close(() => closed.resolve());
      await closed.promise;
    }
  });
});
