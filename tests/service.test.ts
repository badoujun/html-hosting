import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { BlobStore } from '../src/blobs.js';
import { openDatabase, type Db } from '../src/db.js';
import { AppError } from '../src/errors.js';
import { SiteService } from '../src/service.js';
import { MAX_FILE_BYTES, MAX_VERSION_BYTES, mimeTypeForPath } from '../src/validate.js';

type Fixture = { dir: string; db: Db; service: SiteService };

const fixtures: Fixture[] = [];

function makeService(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'html-hosting-unit-'));
  const db = openDatabase(dir);
  const blobs = new BlobStore(dir);
  const service = new SiteService({
    db,
    blobs,
    publicBaseUrl: 'http://localhost:8081',
    logger: { error: () => undefined },
  });
  const fixture = { dir, db, service };
  fixtures.push(fixture);
  return fixture;
}

afterEach(() => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop();
    if (!fixture) continue;
    try {
      fixture.db.close();
    } catch {
      // Already closed.
    }
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

async function expectAppError(action: () => unknown, code: string): Promise<AppError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe(code);
    return appError;
  }
  throw new Error(`expected AppError ${code}, but call succeeded`);
}

const bytes = (text: string) => Buffer.from(text, 'utf8');

describe('SiteService validation', () => {
  it('rejects invalid slugs', async () => {
    const { service } = makeService();
    for (const slug of ['', 'Upper', 'has_underscore', '-leading', 'trailing-', 'a'.repeat(64)]) {
      await expectAppError(
        () => service.publish({ slug, files: [{ path: 'index.html', data: bytes('x') }] }),
        'INVALID_SLUG',
      );
    }
    expect(service.listSites()).toEqual([]);
  });

  it('rejects invalid and duplicate paths without creating a version', async () => {
    const { service } = makeService();
    const badPaths = [
      '../x',
      '/x',
      'a//b',
      'a/',
      'a\\b',
      'a/./b',
      'a/../b',
      'a\u0000b',
      'a\u007fb',
      'a'.repeat(256),
      `${'a'.repeat(255)}/${'b'.repeat(255)}/${'c'.repeat(255)}/${'d'.repeat(255)}/${'e'.repeat(255)}`,
    ];
    for (const path of badPaths) {
      await expectAppError(
        () => service.publish({ slug: 'demo', files: [{ path, data: bytes('x') }] }),
        'INVALID_PATH',
      );
    }
    await expectAppError(
      () =>
        service.publish({
          slug: 'demo',
          files: [
            { path: 'index.html', data: bytes('a') },
            { path: 'index.html', data: bytes('b') },
          ],
        }),
      'INVALID_PATH',
    );
    expect(service.listSites()).toEqual([]);
  });

  it('validates site names', async () => {
    const { service } = makeService();
    const files = [{ path: 'index.html', data: bytes('x') }];
    await expectAppError(() => service.publish({ files }), 'INVALID_INPUT');
    await expectAppError(
      () => service.publish({ name: '   ', files }),
      'INVALID_INPUT',
    );
    await expectAppError(
      () => service.publish({ name: 'n'.repeat(101), files }),
      'INVALID_INPUT',
    );
    await expectAppError(
      () => service.publish({ name: 'bad\u0000name', files }),
      'INVALID_INPUT',
    );
    expect(service.listSites()).toEqual([]);
  });

  it('validates entries and messages', async () => {
    const { service } = makeService();
    await expectAppError(
      () =>
        service.publish({
          slug: 'demo',
          files: [{ path: 'index.html', data: bytes('x') }],
          entry: 'missing.html',
        }),
      'ENTRY_NOT_FOUND',
    );
    for (const entry of ['dir/index.html', 'app.txt', '', '.html', '../index.html']) {
      await expectAppError(
        () =>
          service.publish({
            slug: 'demo',
            files: [{ path: 'index.html', data: bytes('x') }],
            entry,
          }),
        'INVALID_ENTRY',
      );
    }
    await expectAppError(
      () =>
        service.publish({
          slug: 'demo',
          files: [{ path: 'index.html', data: bytes('x') }],
          message: 'm'.repeat(501),
        }),
      'INVALID_INPUT',
    );
    expect(service.listSites()).toEqual([]);
  });

  it('enforces file count, file size, total size and non-empty limits', async () => {
    const { service } = makeService();
    await expectAppError(
      () => service.publish({ slug: 'demo', files: [] }),
      'EMPTY_VERSION',
    );
    await expectAppError(
      () =>
        service.publish({
          slug: 'demo',
          files: Array.from({ length: 201 }, (_, i) => ({
            path: `f${i}.txt`,
            data: bytes('x'),
          })),
        }),
      'TOO_MANY_FILES',
    );
    await expectAppError(
      () =>
        service.publish({
          slug: 'demo',
          files: [{ path: 'index.html', data: new Uint8Array(MAX_FILE_BYTES + 1) }],
        }),
      'FILE_TOO_LARGE',
    );
    const chunk = new Uint8Array(9 * 1024 * 1024);
    await expectAppError(
      () =>
        service.publish({
          slug: 'demo',
          files: [
            { path: 'a.bin', data: chunk },
            { path: 'b.bin', data: chunk },
            { path: 'c.bin', data: new Uint8Array(MAX_VERSION_BYTES - 2 * chunk.byteLength + 1) },
            { path: 'index.html', data: bytes('x') },
          ],
        }),
      'VERSION_TOO_LARGE',
    );
    expect(service.listSites()).toEqual([]);
  });
});

describe('SiteService version semantics', () => {
  it('publishes versions, rolls back without deleting history, and deletes sites', async () => {
    const { service } = makeService();
    const first = await service.publish({
      name: 'Demo Site',
      files: [{ path: 'index.html', data: bytes('<h1>v1</h1>') }],
      message: '  first  ',
    });
    expect(first).toMatchObject({
      slug: 'demo-site',
      name: 'Demo Site',
      version: 1,
      entry: 'index.html',
      fileCount: 1,
      totalBytes: Buffer.byteLength('<h1>v1</h1>'),
      message: 'first',
      url: 'http://localhost:8081/s/demo-site/',
      versionUrl: 'http://localhost:8081/v/demo-site/1/',
    });

    const second = await service.publish({
      slug: 'demo-site',
      name: 'Renamed Demo',
      files: [
        { path: 'index.html', data: bytes('<h1>v2</h1>') },
        { path: 'assets/app.css', data: bytes('body{}') },
      ],
      entry: 'index.html',
    });
    expect(second.version).toBe(2);
    expect(second.name).toBe('Renamed Demo');
    expect(second.fileCount).toBe(2);
    expect(second.message).toBeNull();

    expect(service.listSites()).toHaveLength(1);
    const site = service.listSites()[0];
    expect(site).toMatchObject({
      name: 'Renamed Demo',
      slug: 'demo-site',
      currentVersion: 2,
    });
    expect(site!.publishedAt).toBe(second.createdAt);
    expect(service.listVersions('demo-site')).toMatchObject({
      slug: 'demo-site',
      name: 'Renamed Demo',
      currentVersion: 2,
    });
    expect(
      service.listVersions('demo-site').versions.map((v) => [v.version, v.current]),
    ).toEqual([
      [2, true],
      [1, false],
    ]);

    const v1 = service.resolveVersion('demo-site', 1);
    const v2 = service.resolveVersion('demo-site', 2);
    expect(v1?.version).toBe(1);
    expect(v2?.version).toBe(2);
    expect(service.findFile(v2!.versionId, 'assets/app.css')?.contentType).toBe(
      'text/css; charset=utf-8',
    );

    const rolledBack = await service.rollback('demo-site', 1);
    expect(rolledBack).toEqual({
      slug: 'demo-site',
      currentVersion: 1,
      url: 'http://localhost:8081/s/demo-site/',
    });
    expect(service.resolveCurrent('demo-site')?.version).toBe(1);
    expect(service.listVersions('demo-site').versions).toHaveLength(2);
    expect(service.listVersions('demo-site').currentVersion).toBe(1);
    expect(service.listSites()[0]?.publishedAt).toBe(second.createdAt);

    await service.deleteSite('demo-site');
    expect(service.listSites()).toEqual([]);
    expect(service.resolveCurrent('demo-site')).toBeNull();
    expect(service.resolveVersion('demo-site', 1)).toBeNull();
    expect(service.resolveVersion('demo-site', 2)).toBeNull();

    await expectAppError(() => service.listVersions('demo-site'), 'SITE_NOT_FOUND');
    await expectAppError(() => service.rollback('demo-site', 1), 'SITE_NOT_FOUND');
    await expectAppError(() => service.deleteSite('demo-site'), 'SITE_NOT_FOUND');
  });

  it('auto-generates unique slugs from names and keeps names primary', async () => {
    const { service } = makeService();
    const first = await service.publish({
      name: 'My Site',
      files: [{ path: 'index.html', data: bytes('one') }],
    });
    await sleep(5);
    const second = await service.publish({
      name: 'My-Site',
      files: [{ path: 'index.html', data: bytes('two') }],
    });
    await sleep(5);
    const chinese = await service.publish({
      name: '测试站点',
      files: [{ path: 'index.html', data: bytes('三') }],
    });
    await sleep(5);
    const chineseTwo = await service.publish({
      name: '另一个站点',
      files: [{ path: 'index.html', data: bytes('四') }],
    });
    await sleep(5);
    const updated = await service.publish({
      name: 'My Site',
      files: [{ path: 'index.html', data: bytes('one v2') }],
    });
    expect(first.slug).toBe('my-site');
    expect(second.slug).toBe('my-site-2');
    expect(chinese.slug).toBe('site');
    expect(chineseTwo.slug).toBe('site-2');
    expect(updated.slug).toBe('my-site');
    expect(updated.version).toBe(2);
    expect(service.listVersions('my-site').versions).toHaveLength(2);
    expect(service.listSites().map((site) => [site.name, site.slug])).toEqual([
      ['My Site', 'my-site'],
      ['另一个站点', 'site-2'],
      ['测试站点', 'site'],
      ['My-Site', 'my-site-2'],
    ]);
  });

  it('reports invalid rollback inputs and missing versions', async () => {
    const { service } = makeService();
    await service.publish({
      name: 'Demo',
      slug: 'demo',
      files: [{ path: 'index.html', data: bytes('x') }],
    });
    await expectAppError(() => service.rollback('demo', 0), 'INVALID_INPUT');
    await expectAppError(() => service.rollback('demo', 1.5), 'INVALID_INPUT');
    await expectAppError(() => service.rollback('demo', 9), 'VERSION_NOT_FOUND');
    await expectAppError(() => service.listVersions('Bad'), 'INVALID_SLUG');
  });

  it('maps MIME types by lowercase extension', () => {
    expect(mimeTypeForPath('index.HTML')).toBe('text/html; charset=utf-8');
    expect(mimeTypeForPath('assets/app.css')).toBe('text/css; charset=utf-8');
    expect(mimeTypeForPath('app.mjs')).toBe('text/javascript; charset=utf-8');
    expect(mimeTypeForPath('data.json')).toBe('application/json; charset=utf-8');
    expect(mimeTypeForPath('icon.svg')).toBe('image/svg+xml');
    expect(mimeTypeForPath('font.woff2')).toBe('font/woff2');
    expect(mimeTypeForPath('module.wasm')).toBe('application/wasm');
    expect(mimeTypeForPath('video.mp4')).toBe('video/mp4');
    expect(mimeTypeForPath('README')).toBe('application/octet-stream');
  });
});
