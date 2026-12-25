import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { BlobStore } from '../src/blobs.js';
import { openDatabase } from '../src/db.js';
import { SiteService } from '../src/service.js';
import { MAX_FILE_BYTES } from '../src/validate.js';
import {
  closeAllStacks,
  createTempDir,
  getFreePorts,
  launchMain,
  makeZip,
  markZipEncrypted,
  mcpRpc,
  mcpTool,
  rawRequest,
  startStack,
  uploadFile,
  uploadNewFile,
  type ProcessHandle,
} from './helpers.js';

afterEach(async () => {
  await closeAllStacks();
});

const authHeaders = (token: string): Record<string, string> => ({
  authorization: `Bearer ${token}`,
});

describe('authentication and MCP endpoint', () => {
  it('guards /mcp and /admin/api with bearer auth and serves MCP tools on one port', async () => {
    const stack = await startStack();

    let response = await fetch(`${stack.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' },
    });

    response = await fetch(`${stack.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: '{',
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' },
    });

    response = await fetch(`${stack.baseUrl}/admin/api/sites`);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' },
    });

    response = await fetch(`${stack.baseUrl}/admin/api/auth`);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' },
    });

    response = await fetch(`${stack.baseUrl}/admin/api/auth`, {
      headers: authHeaders('wrong-token'),
    });
    expect(response.status).toBe(401);

    response = await fetch(`${stack.baseUrl}/admin/api/auth`, {
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ authenticated: true });

    response = await fetch(`${stack.baseUrl}/mcp`, {
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');

    response = await fetch(`${stack.baseUrl}/mcp`, {
      method: 'DELETE',
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');

    const init = await mcpRpc(stack.baseUrl, stack.token, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'vitest', version: '1' },
    });
    expect(init.status).toBe(200);
    expect(init.json?.result?.serverInfo?.name).toBe('static-html-hosting');
    expect(init.json?.result?.serverInfo?.version).toBe('1.0.0');

    const tools = await mcpRpc(stack.baseUrl, stack.token, 'tools/list', {});
    expect(tools.status).toBe(200);
    expect(tools.json?.result?.tools?.map((tool) => tool.name)).toEqual([
      'publish_site',
      'list_sites',
      'list_versions',
      'rollback_site',
      'delete_site',
    ]);

    const sites = await mcpTool(stack.baseUrl, stack.token, 'list_sites', {});
    expect(sites.status).toBe(200);
    expect(sites.isError).toBe(false);
    expect(JSON.parse(sites.text)).toEqual({ sites: [] });

    response = await fetch(`${stack.baseUrl}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });
});

describe('MCP publishing, static serving and version history', () => {
  it('publishes with an auto slug, serves, caches, rejects traversal, rolls back and deletes', async () => {
    const stack = await startStack();

    const first = await mcpTool(stack.baseUrl, stack.token, 'publish_site', {
      name: 'Demo Site',
      html: '<h1>v1</h1>',
      message: 'first',
    });
    expect(first.isError).toBe(false);
    const published1 = JSON.parse(first.text);
    expect(published1).toMatchObject({
      slug: 'demo-site',
      name: 'Demo Site',
      version: 1,
      entry: 'index.html',
      url: `${stack.baseUrl}/s/demo-site/`,
      versionUrl: `${stack.baseUrl}/v/demo-site/1/`,
      message: 'first',
      fileCount: 1,
      totalBytes: Buffer.byteLength('<h1>v1</h1>'),
    });

    let response = await fetch(`${stack.baseUrl}/s/demo-site/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<h1>v1</h1>');
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    const etag = response.headers.get('etag');
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    let raw = await rawRequest(stack.baseUrl, '/s/demo-site');
    expect(raw.status).toBe(308);
    expect(raw.headers.location).toBe('/s/demo-site/');
    raw = await rawRequest(stack.baseUrl, '/v/demo-site/1');
    expect(raw.status).toBe(308);
    expect(raw.headers.location).toBe('/v/demo-site/1/');

    response = await fetch(`${stack.baseUrl}/s/demo-site/`, {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(response.status).toBe(304);
    expect(response.headers.get('etag')).toBe(etag);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toBe('');

    response = await fetch(`${stack.baseUrl}/s/demo-site/`, {
      headers: { 'if-none-match': '*' },
    });
    expect(response.status).toBe(304);

    raw = await rawRequest(stack.baseUrl, '/s/demo-site/', { method: 'HEAD' });
    expect(raw.status).toBe(200);
    expect(raw.body.length).toBe(0);
    expect(raw.headers['content-length']).toBe(String(Buffer.byteLength('<h1>v1</h1>')));
    expect(raw.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(raw.headers['cache-control']).toBe('no-cache');

    raw = await rawRequest(stack.baseUrl, '/v/demo-site/1/', { method: 'HEAD' });
    expect(raw.status).toBe(200);
    expect(raw.body.length).toBe(0);
    expect(raw.headers['cache-control']).toBe('public, max-age=31536000, immutable');

    const second = await mcpTool(stack.baseUrl, stack.token, 'publish_site', {
      slug: 'demo-site',
      name: 'Renamed Demo',
      files: [
        { path: 'index.html', content: '<h1>v2</h1>' },
        { path: 'assets/app.css', content: 'body{color:red}' },
      ],
    });
    expect(second.isError).toBe(false);
    const published2 = JSON.parse(second.text);
    expect(published2.version).toBe(2);
    expect(published2.name).toBe('Renamed Demo');
    expect(published2.fileCount).toBe(2);

    response = await fetch(`${stack.baseUrl}/s/demo-site/`);
    expect(await response.text()).toBe('<h1>v2</h1>');
    expect(response.headers.get('cache-control')).toBe('no-cache');

    response = await fetch(`${stack.baseUrl}/v/demo-site/1/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<h1>v1</h1>');
    expect(response.headers.get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );

    response = await fetch(`${stack.baseUrl}/v/demo-site/2/assets/app.css`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(await response.text()).toBe('body{color:red}');

    response = await fetch(`${stack.baseUrl}/s/demo-site/assets/app.css`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache');

    let versions = await mcpTool(stack.baseUrl, stack.token, 'list_versions', {
      slug: 'demo-site',
    });
    expect(versions.isError).toBe(false);
    const versionList = JSON.parse(versions.text);
    expect(versionList.name).toBe('Renamed Demo');
    expect(versionList.currentVersion).toBe(2);
    expect(
      versionList.versions.map((v: { version: number; current: boolean }) => [
        v.version,
        v.current,
      ]),
    ).toEqual([
      [2, true],
      [1, false],
    ]);
    expect(versionList.versions[0].url).toBe(`${stack.baseUrl}/v/demo-site/2/`);
    expect(versionList.versions[1].url).toBe(`${stack.baseUrl}/v/demo-site/1/`);

    const secretPath = join(
      stack.dataDir,
      '..',
      `html-hosting-secret-${process.pid}-${Date.now()}.txt`,
    );
    writeFileSync(secretPath, 'TOP-SECRET');
    try {
      for (const path of [
        '/s/demo-site/%2e%2e/secret.txt',
        '/s/demo-site/..%2fsecret.txt',
        '/s/demo-site/a/../../secret.txt',
        '/s/demo-site//secret.txt',
        '/s/demo-site/%2e%2e%2fsecret.txt',
        '/s/demo-site/..%5csecret.txt',
        '/v/demo-site/1/%2e%2e/secret.txt',
      ]) {
        raw = await rawRequest(stack.baseUrl, path);
        expect(raw.status, path).toBe(404);
        expect(raw.body.toString(), path).not.toContain('TOP-SECRET');
      }
    } finally {
      rmSync(secretPath, { force: true });
    }

    raw = await rawRequest(stack.baseUrl, '/s/missing/');
    expect(raw.status).toBe(404);
    raw = await rawRequest(stack.baseUrl, '/v/missing/1/');
    expect(raw.status).toBe(404);
    raw = await rawRequest(stack.baseUrl, '/v/demo-site/0/');
    expect(raw.status).toBe(404);
    raw = await rawRequest(stack.baseUrl, '/v/demo-site/abc/');
    expect(raw.status).toBe(404);

    const rolledBack = await mcpTool(stack.baseUrl, stack.token, 'rollback_site', {
      slug: 'demo-site',
      version: 1,
    });
    expect(rolledBack.isError).toBe(false);
    expect(JSON.parse(rolledBack.text)).toEqual({
      slug: 'demo-site',
      currentVersion: 1,
      url: `${stack.baseUrl}/s/demo-site/`,
    });

    response = await fetch(`${stack.baseUrl}/s/demo-site/`);
    expect(await response.text()).toBe('<h1>v1</h1>');
    response = await fetch(`${stack.baseUrl}/v/demo-site/2/`);
    expect(await response.text()).toBe('<h1>v2</h1>');

    versions = await mcpTool(stack.baseUrl, stack.token, 'list_versions', {
      slug: 'demo-site',
    });
    const afterRollback = JSON.parse(versions.text);
    expect(afterRollback.currentVersion).toBe(1);
    expect(afterRollback.versions.map((v: { version: number; current: boolean }) => [
      v.version,
      v.current,
    ])).toEqual([
      [2, false],
      [1, true],
    ]);

    const v1 = stack.service.resolveVersion('demo-site', 1);
    const v2 = stack.service.resolveVersion('demo-site', 2);
    const v1Hash = stack.service.findFile(v1!.versionId, 'index.html')!.blobHash;
    const cssHash = stack.service.findFile(v2!.versionId, 'assets/app.css')!.blobHash;
    expect(existsSync(stack.blobs.pathFor(v1Hash))).toBe(true);
    expect(existsSync(stack.blobs.pathFor(cssHash))).toBe(true);

    const deleted = await mcpTool(stack.baseUrl, stack.token, 'delete_site', {
      slug: 'demo-site',
    });
    expect(deleted.isError).toBe(false);
    expect(JSON.parse(deleted.text)).toEqual({ deleted: true, slug: 'demo-site' });
    expect(existsSync(stack.blobs.pathFor(v1Hash))).toBe(false);
    expect(existsSync(stack.blobs.pathFor(cssHash))).toBe(false);

    response = await fetch(`${stack.baseUrl}/s/demo-site/`);
    expect(response.status).toBe(404);
    response = await fetch(`${stack.baseUrl}/v/demo-site/1/`);
    expect(response.status).toBe(404);

    const sites = await mcpTool(stack.baseUrl, stack.token, 'list_sites', {});
    expect(JSON.parse(sites.text)).toEqual({ sites: [] });
  });

  it('reports MCP business errors as isError without creating versions, and decodes base64', async () => {
    const stack = await startStack();

    const errorCases: Array<{ args: Record<string, unknown>; code: string }> = [
      {
        args: {
          name: 'Bad One',
          html: '<p>x</p>',
          files: [{ path: 'index.html', content: 'x' }],
        },
        code: 'INVALID_INPUT',
      },
      { args: { name: 'Bad Two' }, code: 'INVALID_INPUT' },
      {
        args: {
          name: 'Bad Three',
          files: [{ path: 'index.html', content: 'abc', encoding: 'base64' }],
        },
        code: 'INVALID_INPUT',
      },
      {
        args: { name: 'Bad Four', html: 'x', entry: 'other.html' },
        code: 'INVALID_ENTRY',
      },
      {
        args: {
          name: 'Bad Five',
          files: [{ path: 'index.html', content: 'x' }],
          entry: 'missing.html',
        },
        code: 'ENTRY_NOT_FOUND',
      },
      {
        args: {
          name: 'Bad Six',
          files: [{ path: '../x', content: 'x' }],
        },
        code: 'INVALID_PATH',
      },
      { args: { slug: 'Bad', name: 'Bad Seven', html: 'x' }, code: 'INVALID_SLUG' },
      {
        args: { name: 'Bad Eight', html: 'x', entry: 'sub/index.html' },
        code: 'INVALID_ENTRY',
      },
      { args: { html: 'x' }, code: 'INVALID_INPUT' },
      { args: { name: '   ', html: 'x' }, code: 'INVALID_INPUT' },
      { args: { slug: 'no-name-site', html: 'x' }, code: 'INVALID_INPUT' },
    ];

    for (const testCase of errorCases) {
      const result = await mcpTool(
        stack.baseUrl,
        stack.token,
        'publish_site',
        testCase.args,
      );
      expect(result.status).toBe(200);
      expect(result.isError).toBe(true);
      expect(result.text.startsWith(`${testCase.code}: `)).toBe(true);
    }

    let sites = await mcpTool(stack.baseUrl, stack.token, 'list_sites', {});
    expect(JSON.parse(sites.text)).toEqual({ sites: [] });

    const invalidSlug = await mcpTool(
      stack.baseUrl,
      stack.token,
      'list_versions',
      { slug: 'Bad' },
    );
    expect(invalidSlug.isError).toBe(true);
    expect(invalidSlug.text.startsWith('INVALID_SLUG: ')).toBe(true);

    const missingRollback = await mcpTool(
      stack.baseUrl,
      stack.token,
      'rollback_site',
      { slug: 'missing', version: 1 },
    );
    expect(missingRollback.isError).toBe(true);
    expect(missingRollback.text.startsWith('SITE_NOT_FOUND: ')).toBe(true);

    const missingDelete = await mcpTool(
      stack.baseUrl,
      stack.token,
      'delete_site',
      { slug: 'missing' },
    );
    expect(missingDelete.isError).toBe(true);
    expect(missingDelete.text.startsWith('SITE_NOT_FOUND: ')).toBe(true);

    const binary = await mcpTool(stack.baseUrl, stack.token, 'publish_site', {
      name: 'Binary Site',
      files: [
        { path: 'index.html', content: '<p>binary</p>' },
        { path: 'asset.bin', content: 'AAEC\n/w==', encoding: 'base64' },
      ],
    });
    expect(binary.isError).toBe(false);
    expect(JSON.parse(binary.text).slug).toBe('binary-site');
    const response = await fetch(`${stack.baseUrl}/v/binary-site/1/asset.bin`);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(
      Buffer.from([0x00, 0x01, 0x02, 0xff]),
    );

    sites = await mcpTool(stack.baseUrl, stack.token, 'list_sites', {});
    expect(
      JSON.parse(sites.text).sites.map((site: { slug: string; name: string }) => [
        site.slug,
        site.name,
      ]),
    ).toEqual([['binary-site', 'Binary Site']]);
  });
});

describe('public homepage', () => {
  it('lists sites in two columns ordered by publish time and opens links in a new tab', async () => {
    const stack = await startStack();

    let response = await fetch(`${stack.baseUrl}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    let html = await response.text();
    expect(html).toContain('<th scope="col">站点名称</th><th scope="col">发布时间</th>');
    expect(html).toContain('暂无站点');
    expect(html).not.toContain('下一页');

    const older = await mcpTool(stack.baseUrl, stack.token, 'publish_site', {
      name: 'Older Site',
      html: '<h1>older</h1>',
    });
    expect(older.isError).toBe(false);
    const older1 = JSON.parse(older.text);
    await sleep(15);
    const newer = await mcpTool(stack.baseUrl, stack.token, 'publish_site', {
      name: 'Newer Site',
      html: '<h1>newer</h1>',
    });
    expect(newer.isError).toBe(false);
    const newer1 = JSON.parse(newer.text);

    response = await fetch(`${stack.baseUrl}/`);
    html = await response.text();
    expect(html).toContain(
      '<a href="/s/newer-site/" target="_blank" rel="noopener noreferrer">Newer Site</a>',
    );
    expect(html).toContain(
      '<a href="/s/older-site/" target="_blank" rel="noopener noreferrer">Older Site</a>',
    );
    expect(html).toContain(`<time datetime="${newer1.createdAt}">`);
    expect(html).toContain(`<time datetime="${older1.createdAt}">`);
    expect(html.indexOf('>Newer Site</a>')).toBeLessThan(html.indexOf('>Older Site</a>'));
    expect(html).not.toContain('暂无站点');

    await sleep(15);
    const older2 = await mcpTool(stack.baseUrl, stack.token, 'publish_site', {
      slug: 'older-site',
      name: 'Older Site',
      html: '<h1>older v2</h1>',
    });
    expect(older2.isError).toBe(false);
    const older2Data = JSON.parse(older2.text);

    response = await fetch(`${stack.baseUrl}/`);
    html = await response.text();
    expect(html.indexOf('>Older Site</a>')).toBeLessThan(html.indexOf('>Newer Site</a>'));
    expect(html).toContain(`<time datetime="${older2Data.createdAt}">`);

    const xss = await mcpTool(stack.baseUrl, stack.token, 'publish_site', {
      name: '<script>alert(1)</script>',
      html: '<h1>xss</h1>',
    });
    expect(xss.isError).toBe(false);
    const xssData = JSON.parse(xss.text);
    expect(xssData.slug).toBe('script-alert-1-script');
    response = await fetch(`${stack.baseUrl}/`);
    html = await response.text();
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
  });
});

describe('admin API and admin page assets', () => {
  it('serves admin assets with security headers and handles named sites, multipart, ZIP, rollback and delete', async () => {
    const stack = await startStack();

    let raw = await rawRequest(stack.baseUrl, '/admin');
    expect(raw.status).toBe(302);
    expect(raw.headers.location).toBe('/admin/');
    expect(raw.headers['cache-control']).toBe('no-store');

    let response = await fetch(`${stack.baseUrl}/admin/`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    const indexHtml = await response.text();
    expect(indexHtml).toContain('静态站点托管台');
    expect(indexHtml).toContain('站点名称');
    expect(indexHtml).toContain('sessionStorage');
    expect(indexHtml).toContain('accept=".html,.htm,.zip"');
    expect(indexHtml).toContain('id="login-view"');
    expect(indexHtml).toContain('验证并进入');
    expect(indexHtml).toContain('退出登录');
    expect(indexHtml).toContain('id="logout-button"');
    expect(indexHtml).not.toContain('slug-input');
    expect(indexHtml).not.toMatch(/<script(?![^>]*src=)/);

    response = await fetch(`${stack.baseUrl}/admin/app.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    const appJs = await response.text();
    expect(appJs).toContain('Authorization');
    expect(appJs).toContain('window.confirm');
    expect(appJs).toContain('sessionStorage');
    expect(appJs).toContain('/admin/api/auth');
    expect(appJs).toContain('/admin/api/sites/publish');
    expect(appJs).toContain('退出登录');
    expect(appJs).not.toContain('localStorage');
    expect(appJs).not.toContain('document.cookie');
    expect(appJs).not.toContain('innerHTML');

    response = await fetch(`${stack.baseUrl}/admin/style.css`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');

    response = await fetch(`${stack.baseUrl}/admin/index.html`);
    expect(response.status).toBe(404);

    response = await fetch(`${stack.baseUrl}/admin/api/sites/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' },
    });

    let upload = await uploadNewFile(
      stack.baseUrl,
      stack.token,
      'page.html',
      '<h1>admin v1</h1>',
      { name: 'Admin Demo', message: 'first' },
    );
    expect(upload.status).toBe(200);
    expect(upload.headers.get('cache-control')).toBe('no-store');
    const first = await upload.json();
    expect(first).toMatchObject({
      slug: 'admin-demo',
      name: 'Admin Demo',
      version: 1,
      entry: 'index.html',
      url: `${stack.baseUrl}/s/admin-demo/`,
      versionUrl: `${stack.baseUrl}/v/admin-demo/1/`,
    });

    response = await fetch(`${stack.baseUrl}/s/admin-demo/`);
    expect(await response.text()).toBe('<h1>admin v1</h1>');

    const rootZip = await makeZip([
      { path: 'index.html', content: '<h1>admin v2</h1>' },
      { path: 'assets/app.css', content: 'body{margin:0}' },
    ]);
    upload = await uploadFile(
      stack.baseUrl,
      stack.token,
      'admin-demo',
      'site.zip',
      rootZip,
      { name: 'Admin Demo Renamed', message: 'second' },
    );
    expect(upload.status).toBe(200);
    const second = await upload.json();
    expect(second.version).toBe(2);
    expect(second.name).toBe('Admin Demo Renamed');
    expect(second.fileCount).toBe(2);

    response = await fetch(`${stack.baseUrl}/s/admin-demo/`);
    expect(await response.text()).toBe('<h1>admin v2</h1>');
    response = await fetch(`${stack.baseUrl}/v/admin-demo/1/`);
    expect(await response.text()).toBe('<h1>admin v1</h1>');
    response = await fetch(`${stack.baseUrl}/v/admin-demo/2/assets/app.css`);
    expect(response.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(await response.text()).toBe('body{margin:0}');

    response = await fetch(`${stack.baseUrl}/`);
    const homepage = await response.text();
    expect(homepage).toContain('Admin Demo Renamed');
    expect(homepage).toContain('href="/s/admin-demo/"');

    upload = await uploadNewFile(
      stack.baseUrl,
      stack.token,
      'page.html',
      '<p>x</p>',
      {},
    );
    expect(upload.status).toBe(400);
    expect((await upload.json()).error.code).toBe('INVALID_INPUT');

    upload = await uploadFile(
      stack.baseUrl,
      stack.token,
      'does-not-exist',
      'page.html',
      '<p>x</p>',
      {},
    );
    expect(upload.status).toBe(400);
    expect((await upload.json()).error.code).toBe('INVALID_INPUT');

    const nestedZip = await makeZip([
      { path: 'site/index.html', content: '<h1>nested</h1>' },
    ]);
    upload = await uploadNewFile(
      stack.baseUrl,
      stack.token,
      'nested.zip',
      nestedZip,
      { name: 'Nested Demo' },
    );
    expect(upload.status).toBe(400);
    const nestedError = await upload.json();
    expect(['ENTRY_NOT_FOUND', 'INVALID_ENTRY']).toContain(nestedError.error.code);

    const encryptedZip = markZipEncrypted(
      await makeZip([{ path: 'index.html', content: '<h1>encrypted</h1>' }]),
    );
    upload = await uploadNewFile(
      stack.baseUrl,
      stack.token,
      'encrypted.zip',
      encryptedZip,
      { name: 'Encrypted Demo' },
    );
    expect(upload.status).toBe(400);
    expect((await upload.json()).error.code).toBe('INVALID_ARCHIVE');

    const manyZip = await makeZip(
      Array.from({ length: 201 }, (_, i) => ({ path: `f${i}.txt`, content: 'x' })),
    );
    upload = await uploadNewFile(
      stack.baseUrl,
      stack.token,
      'many.zip',
      manyZip,
      { name: 'Many Demo' },
    );
    expect(upload.status).toBe(413);
    expect((await upload.json()).error.code).toBe('TOO_MANY_FILES');

    const nineMiB = Buffer.alloc(9 * 1024 * 1024);
    const oversizedZip = await makeZip(
      [
        { path: 'a.bin', content: nineMiB },
        { path: 'b.bin', content: nineMiB },
        { path: 'c.bin', content: nineMiB },
        { path: 'index.html', content: 'x' },
      ],
      { compress: true },
    );
    expect(oversizedZip.length).toBeLessThan(1024 * 1024);
    upload = await uploadNewFile(
      stack.baseUrl,
      stack.token,
      'oversized.zip',
      oversizedZip,
      { name: 'Oversized Demo' },
    );
    expect(upload.status).toBe(413);
    expect((await upload.json()).error.code).toBe('VERSION_TOO_LARGE');

    const singleOversizedZip = await makeZip(
      [{ path: 'index.html', content: Buffer.alloc(MAX_FILE_BYTES + 1) }],
      { compress: true },
    );
    upload = await uploadNewFile(
      stack.baseUrl,
      stack.token,
      'single-oversized.zip',
      singleOversizedZip,
      { name: 'Single Oversized Demo' },
    );
    expect(upload.status).toBe(413);
    expect((await upload.json()).error.code).toBe('FILE_TOO_LARGE');

    response = await fetch(`${stack.baseUrl}/admin/api/sites/publish`, {
      method: 'POST',
      headers: { ...authHeaders(stack.token), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('INVALID_INPUT');

    upload = await uploadNewFile(
      stack.baseUrl,
      stack.token,
      'note.txt',
      'hello',
      { name: 'X' },
    );
    expect(upload.status).toBe(400);
    expect((await upload.json()).error.code).toBe('INVALID_INPUT');

    upload = await uploadNewFile(
      stack.baseUrl,
      stack.token,
      'page.html',
      '<p>x</p>',
      { name: 'X', entry: 'other.html' },
    );
    expect(upload.status).toBe(400);
    expect((await upload.json()).error.code).toBe('INVALID_ENTRY');

    response = await fetch(`${stack.baseUrl}/admin/api/sites`, {
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const sites = await response.json();
    expect(sites.sites.map((site: { slug: string; name: string }) => [site.slug, site.name])).toEqual([
      ['admin-demo', 'Admin Demo Renamed'],
    ]);
    expect(typeof sites.sites[0].publishedAt).toBe('string');

    response = await fetch(`${stack.baseUrl}/admin/api/sites/admin-demo/rollback`, {
      method: 'POST',
      headers: { ...authHeaders(stack.token), 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1 }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      slug: 'admin-demo',
      currentVersion: 1,
      url: `${stack.baseUrl}/s/admin-demo/`,
    });

    response = await fetch(`${stack.baseUrl}/s/admin-demo/`);
    expect(await response.text()).toBe('<h1>admin v1</h1>');

    response = await fetch(`${stack.baseUrl}/admin/api/sites/admin-demo/versions`, {
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(200);
    const versions = await response.json();
    expect(versions.name).toBe('Admin Demo Renamed');
    expect(versions.currentVersion).toBe(1);
    expect(versions.versions).toHaveLength(2);
    expect(
      versions.versions.map((version: { version: number; current: boolean }) => [
        version.version,
        version.current,
      ]),
    ).toEqual([
      [2, false],
      [1, true],
    ]);

    for (const body of [{ version: 0 }, { version: '1' }, {}, null]) {
      response = await fetch(`${stack.baseUrl}/admin/api/sites/admin-demo/rollback`, {
        method: 'POST',
        headers: { ...authHeaders(stack.token), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe('INVALID_INPUT');
    }

    response = await fetch(`${stack.baseUrl}/admin/api/sites/missing`, {
      method: 'DELETE',
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(404);
    expect((await response.json()).error.code).toBe('SITE_NOT_FOUND');

    response = await fetch(`${stack.baseUrl}/admin/api/sites/admin-demo`, {
      method: 'DELETE',
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');

    response = await fetch(`${stack.baseUrl}/s/admin-demo/`);
    expect(response.status).toBe(404);
    response = await fetch(`${stack.baseUrl}/v/admin-demo/1/`);
    expect(response.status).toBe(404);

    response = await fetch(`${stack.baseUrl}/admin/api/sites`, {
      headers: authHeaders(stack.token),
    });
    expect(await response.json()).toEqual({ sites: [] });
  });
});

describe('startup GC and missing blob handling', () => {
  it('cleans unreferenced blobs on startup and after delete, and returns 500 for a missing referenced blob', async () => {
    const dataDir = createTempDir('html-hosting-gc-');
    const [port] = await getFreePorts(1);
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = 'gc-test-token';
    let handle: ProcessHandle | undefined;
    let upload: Response;

    try {
      const db = openDatabase(dataDir);
      const blobs = new BlobStore(dataDir);
      const service = new SiteService({
        db,
        blobs,
        publicBaseUrl: baseUrl,
        logger: { error: () => undefined },
      });
      await service.publish({
        name: 'Keep Site',
        files: [{ path: 'index.html', data: Buffer.from('<h1>keep</h1>') }],
      });
      const keepVersion = service.resolveCurrent('keep-site');
      const keepHash = service.findFile(keepVersion!.versionId, 'index.html')!.blobHash;
      db.close();
      expect(existsSync(blobs.pathFor(keepHash))).toBe(true);

      const orphanHash = 'a'.repeat(64);
      const orphanDir = join(dataDir, 'blobs', 'aa');
      mkdirSync(orphanDir, { recursive: true });
      const orphanPath = join(orphanDir, orphanHash);
      writeFileSync(orphanPath, 'orphan blob');
      const strayTmp = join(dataDir, 'tmp', 'stray');
      writeFileSync(strayTmp, 'stray');

      handle = launchMain({
        HOSTING_TOKEN: token,
        PORT: String(port),
        PUBLIC_BASE_URL: baseUrl,
        DATA_DIR: dataDir,
        HOST: '127.0.0.1',
      });
      await handle.waitForHttp(`${baseUrl}/healthz`);

      expect(existsSync(orphanPath)).toBe(false);
      expect(existsSync(strayTmp)).toBe(false);
      expect(existsSync(blobs.pathFor(keepHash))).toBe(true);

      let response = await fetch(`${baseUrl}/s/keep-site/`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('<h1>keep</h1>');

      response = await fetch(`${baseUrl}/admin/api/sites/keep-site`, {
        method: 'DELETE',
        headers: authHeaders(token),
      });
      expect(response.status).toBe(204);
      expect(existsSync(blobs.pathFor(keepHash))).toBe(false);
      response = await fetch(`${baseUrl}/s/keep-site/`);
      expect(response.status).toBe(404);
      response = await fetch(`${baseUrl}/v/keep-site/1/`);
      expect(response.status).toBe(404);

      upload = await uploadNewFile(
        baseUrl,
        token,
        'index.html',
        '<h1>missing</h1>',
        { name: 'Missing Blob' },
      );
      expect(upload.status).toBe(200);
      const missingHash = createHash('sha256')
        .update('<h1>missing</h1>')
        .digest('hex');
      const missingPath = join(dataDir, 'blobs', missingHash.slice(0, 2), missingHash);
      expect(existsSync(missingPath)).toBe(true);
      rmSync(missingPath);

      response = await fetch(`${baseUrl}/s/missing-blob/`);
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).toBe('Internal Server Error');
      expect(body).not.toContain(dataDir);
      expect(body).not.toContain(missingHash);
    } finally {
      if (handle) await handle.stop().catch(() => undefined);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
