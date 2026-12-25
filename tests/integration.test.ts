import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  type ProcessHandle,
} from './helpers.js';

afterEach(async () => {
  await closeAllStacks();
});

const authHeaders = (token: string): Record<string, string> => ({
  authorization: `Bearer ${token}`,
});

describe('authentication and MCP endpoint', () => {
  it('guards /mcp and /admin/api with bearer auth and serves MCP tools', async () => {
    const stack = await startStack();

    let response = await fetch(`${stack.controlUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' },
    });

    response = await fetch(`${stack.controlUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: '{',
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' },
    });

    response = await fetch(`${stack.controlUrl}/admin/api/sites`);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' },
    });

    response = await fetch(`${stack.controlUrl}/mcp`, {
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');

    response = await fetch(`${stack.controlUrl}/mcp`, {
      method: 'DELETE',
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');

    const init = await mcpRpc(stack.controlUrl, stack.token, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'vitest', version: '1' },
    });
    expect(init.status).toBe(200);
    expect(init.json?.result?.serverInfo?.name).toBe('static-html-hosting');
    expect(init.json?.result?.serverInfo?.version).toBe('1.0.0');

    const tools = await mcpRpc(stack.controlUrl, stack.token, 'tools/list', {});
    expect(tools.status).toBe(200);
    expect(tools.json?.result?.tools?.map((tool) => tool.name)).toEqual([
      'publish_site',
      'list_sites',
      'list_versions',
      'rollback_site',
      'delete_site',
    ]);

    const sites = await mcpTool(stack.controlUrl, stack.token, 'list_sites', {});
    expect(sites.status).toBe(200);
    expect(sites.isError).toBe(false);
    expect(JSON.parse(sites.text)).toEqual({ sites: [] });
  });
});

describe('MCP publishing, static serving and version history', () => {
  it('publishes, serves, caches, rejects traversal, rolls back and deletes', async () => {
    const stack = await startStack();

    const first = await mcpTool(stack.controlUrl, stack.token, 'publish_site', {
      slug: 'demo',
      html: '<h1>v1</h1>',
      message: 'first',
    });
    expect(first.isError).toBe(false);
    const published1 = JSON.parse(first.text);
    expect(published1).toMatchObject({
      slug: 'demo',
      version: 1,
      entry: 'index.html',
      url: `${stack.publicUrl}/s/demo/`,
      versionUrl: `${stack.publicUrl}/v/demo/1/`,
      message: 'first',
      fileCount: 1,
      totalBytes: Buffer.byteLength('<h1>v1</h1>'),
    });

    let response = await fetch(`${stack.publicUrl}/s/demo/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<h1>v1</h1>');
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    const etag = response.headers.get('etag');
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    let raw = await rawRequest(stack.publicUrl, '/s/demo');
    expect(raw.status).toBe(308);
    expect(raw.headers.location).toBe('/s/demo/');
    raw = await rawRequest(stack.publicUrl, '/v/demo/1');
    expect(raw.status).toBe(308);
    expect(raw.headers.location).toBe('/v/demo/1/');

    response = await fetch(`${stack.publicUrl}/s/demo/`, {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(response.status).toBe(304);
    expect(response.headers.get('etag')).toBe(etag);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toBe('');

    response = await fetch(`${stack.publicUrl}/s/demo/`, {
      headers: { 'if-none-match': '*' },
    });
    expect(response.status).toBe(304);

    raw = await rawRequest(stack.publicUrl, '/s/demo/', { method: 'HEAD' });
    expect(raw.status).toBe(200);
    expect(raw.body.length).toBe(0);
    expect(raw.headers['content-length']).toBe(String(Buffer.byteLength('<h1>v1</h1>')));
    expect(raw.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(raw.headers['cache-control']).toBe('no-cache');

    raw = await rawRequest(stack.publicUrl, '/v/demo/1/', { method: 'HEAD' });
    expect(raw.status).toBe(200);
    expect(raw.body.length).toBe(0);
    expect(raw.headers['cache-control']).toBe('public, max-age=31536000, immutable');

    const second = await mcpTool(stack.controlUrl, stack.token, 'publish_site', {
      slug: 'demo',
      files: [
        { path: 'index.html', content: '<h1>v2</h1>' },
        { path: 'assets/app.css', content: 'body{color:red}' },
      ],
    });
    expect(second.isError).toBe(false);
    const published2 = JSON.parse(second.text);
    expect(published2.version).toBe(2);
    expect(published2.fileCount).toBe(2);

    response = await fetch(`${stack.publicUrl}/s/demo/`);
    expect(await response.text()).toBe('<h1>v2</h1>');
    expect(response.headers.get('cache-control')).toBe('no-cache');

    response = await fetch(`${stack.publicUrl}/v/demo/1/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<h1>v1</h1>');
    expect(response.headers.get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );

    response = await fetch(`${stack.publicUrl}/v/demo/2/assets/app.css`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(await response.text()).toBe('body{color:red}');

    response = await fetch(`${stack.publicUrl}/s/demo/assets/app.css`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache');

    let versions = await mcpTool(stack.controlUrl, stack.token, 'list_versions', {
      slug: 'demo',
    });
    expect(versions.isError).toBe(false);
    const versionList = JSON.parse(versions.text);
    expect(versionList.currentVersion).toBe(2);
    expect(versionList.versions.map((v: { version: number; current: boolean }) => [v.version, v.current])).toEqual([
      [2, true],
      [1, false],
    ]);
    expect(versionList.versions[0].url).toBe(`${stack.publicUrl}/v/demo/2/`);
    expect(versionList.versions[1].url).toBe(`${stack.publicUrl}/v/demo/1/`);

    const secretPath = join(stack.dataDir, '..', `html-hosting-secret-${process.pid}-${Date.now()}.txt`);
    writeFileSync(secretPath, 'TOP-SECRET');
    try {
      for (const path of [
        '/s/demo/%2e%2e/secret.txt',
        '/s/demo/..%2fsecret.txt',
        '/s/demo/a/../../secret.txt',
        '/s/demo//secret.txt',
        '/s/demo/%2e%2e%2fsecret.txt',
        '/s/demo/..%5csecret.txt',
        '/v/demo/1/%2e%2e/secret.txt',
      ]) {
        raw = await rawRequest(stack.publicUrl, path);
        expect(raw.status, path).toBe(404);
        expect(raw.body.toString(), path).not.toContain('TOP-SECRET');
      }
    } finally {
      rmSync(secretPath, { force: true });
    }

    raw = await rawRequest(stack.publicUrl, '/s/missing/');
    expect(raw.status).toBe(404);
    raw = await rawRequest(stack.publicUrl, '/v/missing/1/');
    expect(raw.status).toBe(404);
    raw = await rawRequest(stack.publicUrl, '/v/demo/0/');
    expect(raw.status).toBe(404);
    raw = await rawRequest(stack.publicUrl, '/v/demo/abc/');
    expect(raw.status).toBe(404);

    const rolledBack = await mcpTool(stack.controlUrl, stack.token, 'rollback_site', {
      slug: 'demo',
      version: 1,
    });
    expect(rolledBack.isError).toBe(false);
    expect(JSON.parse(rolledBack.text)).toEqual({
      slug: 'demo',
      currentVersion: 1,
      url: `${stack.publicUrl}/s/demo/`,
    });

    response = await fetch(`${stack.publicUrl}/s/demo/`);
    expect(await response.text()).toBe('<h1>v1</h1>');
    response = await fetch(`${stack.publicUrl}/v/demo/2/`);
    expect(await response.text()).toBe('<h1>v2</h1>');

    versions = await mcpTool(stack.controlUrl, stack.token, 'list_versions', {
      slug: 'demo',
    });
    const afterRollback = JSON.parse(versions.text);
    expect(afterRollback.currentVersion).toBe(1);
    expect(afterRollback.versions.map((v: { version: number; current: boolean }) => [v.version, v.current])).toEqual([
      [2, false],
      [1, true],
    ]);

    const v1 = stack.service.resolveVersion('demo', 1);
    const v2 = stack.service.resolveVersion('demo', 2);
    const v1Hash = stack.service.findFile(v1!.versionId, 'index.html')!.blobHash;
    const cssHash = stack.service.findFile(v2!.versionId, 'assets/app.css')!.blobHash;
    expect(existsSync(stack.blobs.pathFor(v1Hash))).toBe(true);
    expect(existsSync(stack.blobs.pathFor(cssHash))).toBe(true);

    const deleted = await mcpTool(stack.controlUrl, stack.token, 'delete_site', {
      slug: 'demo',
    });
    expect(deleted.isError).toBe(false);
    expect(JSON.parse(deleted.text)).toEqual({ deleted: true, slug: 'demo' });
    expect(existsSync(stack.blobs.pathFor(v1Hash))).toBe(false);
    expect(existsSync(stack.blobs.pathFor(cssHash))).toBe(false);

    response = await fetch(`${stack.publicUrl}/s/demo/`);
    expect(response.status).toBe(404);
    response = await fetch(`${stack.publicUrl}/v/demo/1/`);
    expect(response.status).toBe(404);

    const sites = await mcpTool(stack.controlUrl, stack.token, 'list_sites', {});
    expect(JSON.parse(sites.text)).toEqual({ sites: [] });
  });

  it('reports MCP business errors as isError without creating versions, and decodes base64', async () => {
    const stack = await startStack();

    const errorCases: Array<{ args: Record<string, unknown>; code: string }> = [
      {
        args: {
          slug: 'bad1',
          html: '<p>x</p>',
          files: [{ path: 'index.html', content: 'x' }],
        },
        code: 'INVALID_INPUT',
      },
      { args: { slug: 'bad2' }, code: 'INVALID_INPUT' },
      {
        args: {
          slug: 'bad3',
          files: [{ path: 'index.html', content: 'abc', encoding: 'base64' }],
        },
        code: 'INVALID_INPUT',
      },
      { args: { slug: 'bad4', html: 'x', entry: 'other.html' }, code: 'INVALID_ENTRY' },
      {
        args: {
          slug: 'bad5',
          files: [{ path: 'index.html', content: 'x' }],
          entry: 'missing.html',
        },
        code: 'ENTRY_NOT_FOUND',
      },
      {
        args: {
          slug: 'bad6',
          files: [{ path: '../x', content: 'x' }],
        },
        code: 'INVALID_PATH',
      },
      { args: { slug: 'Bad', html: 'x' }, code: 'INVALID_SLUG' },
      { args: { slug: 'bad7', html: 'x', entry: 'sub/index.html' }, code: 'INVALID_ENTRY' },
    ];

    for (const testCase of errorCases) {
      const result = await mcpTool(
        stack.controlUrl,
        stack.token,
        'publish_site',
        testCase.args,
      );
      expect(result.status).toBe(200);
      expect(result.isError).toBe(true);
      expect(result.text.startsWith(`${testCase.code}: `)).toBe(true);
    }

    let sites = await mcpTool(stack.controlUrl, stack.token, 'list_sites', {});
    expect(JSON.parse(sites.text)).toEqual({ sites: [] });

    const invalidSlug = await mcpTool(
      stack.controlUrl,
      stack.token,
      'list_versions',
      { slug: 'Bad' },
    );
    expect(invalidSlug.isError).toBe(true);
    expect(invalidSlug.text.startsWith('INVALID_SLUG: ')).toBe(true);

    const missingRollback = await mcpTool(
      stack.controlUrl,
      stack.token,
      'rollback_site',
      { slug: 'missing', version: 1 },
    );
    expect(missingRollback.isError).toBe(true);
    expect(missingRollback.text.startsWith('SITE_NOT_FOUND: ')).toBe(true);

    const missingDelete = await mcpTool(
      stack.controlUrl,
      stack.token,
      'delete_site',
      { slug: 'missing' },
    );
    expect(missingDelete.isError).toBe(true);
    expect(missingDelete.text.startsWith('SITE_NOT_FOUND: ')).toBe(true);

    const binary = await mcpTool(stack.controlUrl, stack.token, 'publish_site', {
      slug: 'binary',
      files: [
        { path: 'index.html', content: '<p>binary</p>' },
        { path: 'asset.bin', content: 'AAEC\n/w==', encoding: 'base64' },
      ],
    });
    expect(binary.isError).toBe(false);
    const response = await fetch(`${stack.publicUrl}/v/binary/1/asset.bin`);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(
      Buffer.from([0x00, 0x01, 0x02, 0xff]),
    );

    sites = await mcpTool(stack.controlUrl, stack.token, 'list_sites', {});
    expect(JSON.parse(sites.text).sites.map((site: { slug: string }) => site.slug)).toEqual([
      'binary',
    ]);
  });
});

describe('admin API and admin page assets', () => {
  it('serves admin assets with security headers and handles multipart, ZIP, rollback and delete', async () => {
    const stack = await startStack();

    let raw = await rawRequest(stack.controlUrl, '/admin');
    expect(raw.status).toBe(302);
    expect(raw.headers.location).toBe('/admin/');
    expect(raw.headers['cache-control']).toBe('no-store');

    let response = await fetch(`${stack.controlUrl}/admin/`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    const indexHtml = await response.text();
    expect(indexHtml).toContain('静态站点托管台');
    expect(indexHtml).toContain('accept=".html,.htm,.zip"');
    expect(indexHtml).not.toContain('localStorage');
    expect(indexHtml).not.toMatch(/<script(?![^>]*src=)/);

    response = await fetch(`${stack.controlUrl}/admin/app.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    const appJs = await response.text();
    expect(appJs).toContain('Authorization');
    expect(appJs).toContain('window.confirm');
    expect(appJs).not.toContain('localStorage');
    expect(appJs).not.toContain('sessionStorage');
    expect(appJs).not.toContain('document.cookie');
    expect(appJs).not.toContain('innerHTML');

    response = await fetch(`${stack.controlUrl}/admin/style.css`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');

    response = await fetch(`${stack.controlUrl}/admin/index.html`);
    expect(response.status).toBe(404);

    response = await fetch(`${stack.controlUrl}/admin/api/sites/admin-demo/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' },
    });

    let upload = await uploadFile(
      stack.controlUrl,
      stack.token,
      'admin-demo',
      'page.html',
      '<h1>admin v1</h1>',
      { message: 'first' },
    );
    expect(upload.status).toBe(200);
    expect(upload.headers.get('cache-control')).toBe('no-store');
    const first = await upload.json();
    expect(first).toMatchObject({
      slug: 'admin-demo',
      version: 1,
      entry: 'index.html',
      url: `${stack.publicUrl}/s/admin-demo/`,
      versionUrl: `${stack.publicUrl}/v/admin-demo/1/`,
    });

    response = await fetch(`${stack.publicUrl}/s/admin-demo/`);
    expect(await response.text()).toBe('<h1>admin v1</h1>');

    const rootZip = await makeZip([
      { path: 'index.html', content: '<h1>admin v2</h1>' },
      { path: 'assets/app.css', content: 'body{margin:0}' },
    ]);
    upload = await uploadFile(
      stack.controlUrl,
      stack.token,
      'admin-demo',
      'site.zip',
      rootZip,
      { message: 'second' },
    );
    expect(upload.status).toBe(200);
    const second = await upload.json();
    expect(second.version).toBe(2);
    expect(second.fileCount).toBe(2);

    response = await fetch(`${stack.publicUrl}/s/admin-demo/`);
    expect(await response.text()).toBe('<h1>admin v2</h1>');
    response = await fetch(`${stack.publicUrl}/v/admin-demo/1/`);
    expect(await response.text()).toBe('<h1>admin v1</h1>');
    response = await fetch(`${stack.publicUrl}/v/admin-demo/2/assets/app.css`);
    expect(response.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(await response.text()).toBe('body{margin:0}');

    const nestedZip = await makeZip([
      { path: 'site/index.html', content: '<h1>nested</h1>' },
    ]);
    upload = await uploadFile(
      stack.controlUrl,
      stack.token,
      'nested-demo',
      'nested.zip',
      nestedZip,
    );
    expect(upload.status).toBe(400);
    const nestedError = await upload.json();
    expect(['ENTRY_NOT_FOUND', 'INVALID_ENTRY']).toContain(nestedError.error.code);

    const encryptedZip = markZipEncrypted(
      await makeZip([{ path: 'index.html', content: '<h1>encrypted</h1>' }]),
    );
    upload = await uploadFile(
      stack.controlUrl,
      stack.token,
      'encrypted-demo',
      'encrypted.zip',
      encryptedZip,
    );
    expect(upload.status).toBe(400);
    expect((await upload.json()).error.code).toBe('INVALID_ARCHIVE');

    const manyZip = await makeZip(
      Array.from({ length: 201 }, (_, i) => ({ path: `f${i}.txt`, content: 'x' })),
    );
    upload = await uploadFile(
      stack.controlUrl,
      stack.token,
      'many-demo',
      'many.zip',
      manyZip,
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
    upload = await uploadFile(
      stack.controlUrl,
      stack.token,
      'oversized-demo',
      'oversized.zip',
      oversizedZip,
    );
    expect(upload.status).toBe(413);
    expect((await upload.json()).error.code).toBe('VERSION_TOO_LARGE');

    const singleOversizedZip = await makeZip(
      [{ path: 'index.html', content: Buffer.alloc(MAX_FILE_BYTES + 1) }],
      { compress: true },
    );
    upload = await uploadFile(
      stack.controlUrl,
      stack.token,
      'single-oversized-demo',
      'single-oversized.zip',
      singleOversizedZip,
    );
    expect(upload.status).toBe(413);
    expect((await upload.json()).error.code).toBe('FILE_TOO_LARGE');

    response = await fetch(`${stack.controlUrl}/admin/api/sites/x/publish`, {
      method: 'POST',
      headers: { ...authHeaders(stack.token), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('INVALID_INPUT');

    upload = await uploadFile(stack.controlUrl, stack.token, 'x', 'note.txt', 'hello');
    expect(upload.status).toBe(400);
    expect((await upload.json()).error.code).toBe('INVALID_INPUT');

    upload = await uploadFile(
      stack.controlUrl,
      stack.token,
      'x',
      'page.html',
      '<p>x</p>',
      { entry: 'other.html' },
    );
    expect(upload.status).toBe(400);
    expect((await upload.json()).error.code).toBe('INVALID_ENTRY');

    response = await fetch(`${stack.controlUrl}/admin/api/sites`, {
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const sites = await response.json();
    expect(sites.sites.map((site: { slug: string }) => site.slug)).toEqual(['admin-demo']);

    response = await fetch(`${stack.controlUrl}/admin/api/sites/admin-demo/rollback`, {
      method: 'POST',
      headers: { ...authHeaders(stack.token), 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1 }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      slug: 'admin-demo',
      currentVersion: 1,
      url: `${stack.publicUrl}/s/admin-demo/`,
    });

    response = await fetch(`${stack.publicUrl}/s/admin-demo/`);
    expect(await response.text()).toBe('<h1>admin v1</h1>');

    response = await fetch(`${stack.controlUrl}/admin/api/sites/admin-demo/versions`, {
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(200);
    const versions = await response.json();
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
      response = await fetch(`${stack.controlUrl}/admin/api/sites/admin-demo/rollback`, {
        method: 'POST',
        headers: { ...authHeaders(stack.token), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe('INVALID_INPUT');
    }

    response = await fetch(`${stack.controlUrl}/admin/api/sites/missing`, {
      method: 'DELETE',
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(404);
    expect((await response.json()).error.code).toBe('SITE_NOT_FOUND');

    response = await fetch(`${stack.controlUrl}/admin/api/sites/admin-demo`, {
      method: 'DELETE',
      headers: authHeaders(stack.token),
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');

    response = await fetch(`${stack.publicUrl}/s/admin-demo/`);
    expect(response.status).toBe(404);
    response = await fetch(`${stack.publicUrl}/v/admin-demo/1/`);
    expect(response.status).toBe(404);

    response = await fetch(`${stack.controlUrl}/admin/api/sites`, {
      headers: authHeaders(stack.token),
    });
    expect(await response.json()).toEqual({ sites: [] });
  });
});

describe('startup GC and missing blob handling', () => {
  it('cleans unreferenced blobs on startup and after delete, and returns 500 for a missing referenced blob', async () => {
    const dataDir = createTempDir('html-hosting-gc-');
    const [publicPort, controlPort] = await getFreePorts(2);
    const publicUrl = `http://127.0.0.1:${publicPort}`;
    const controlUrl = `http://127.0.0.1:${controlPort}`;
    const token = 'gc-test-token';
    let handle: ProcessHandle | undefined;
    let upload: Response;

    try {
      const db = openDatabase(dataDir);
      const blobs = new BlobStore(dataDir);
      const service = new SiteService({
        db,
        blobs,
        publicBaseUrl: publicUrl,
        logger: { error: () => undefined },
      });
      await service.publish({
        slug: 'keep',
        files: [{ path: 'index.html', data: Buffer.from('<h1>keep</h1>') }],
      });
      const keepVersion = service.resolveCurrent('keep');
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
        PUBLIC_PORT: String(publicPort),
        CONTROL_PORT: String(controlPort),
        PUBLIC_BASE_URL: publicUrl,
        DATA_DIR: dataDir,
        HOST: '127.0.0.1',
      });
      await handle.waitForHttp(`${controlUrl}/healthz`);

      expect(existsSync(orphanPath)).toBe(false);
      expect(existsSync(strayTmp)).toBe(false);
      expect(existsSync(blobs.pathFor(keepHash))).toBe(true);

      let response = await fetch(`${publicUrl}/s/keep/`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('<h1>keep</h1>');

      response = await fetch(`${controlUrl}/admin/api/sites/keep`, {
        method: 'DELETE',
        headers: authHeaders(token),
      });
      expect(response.status).toBe(204);
      expect(existsSync(blobs.pathFor(keepHash))).toBe(false);
      response = await fetch(`${publicUrl}/s/keep/`);
      expect(response.status).toBe(404);
      response = await fetch(`${publicUrl}/v/keep/1/`);
      expect(response.status).toBe(404);

      upload = await uploadFile(
        controlUrl,
        token,
        'missing-blob',
        'index.html',
        '<h1>missing</h1>',
      );
      expect(upload.status).toBe(200);
      const missingHash = createHash('sha256')
        .update('<h1>missing</h1>')
        .digest('hex');
      const missingPath = join(dataDir, 'blobs', missingHash.slice(0, 2), missingHash);
      expect(existsSync(missingPath)).toBe(true);
      rmSync(missingPath);

      response = await fetch(`${publicUrl}/s/missing-blob/`);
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


