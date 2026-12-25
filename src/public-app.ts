import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { BlobStore } from './blobs.js';
import type {
  ManifestFile,
  ResolvedVersion,
  ServiceLogger,
  SiteService,
  SiteSummary,
} from './service.js';

export type PublicAppOptions = {
  service: SiteService;
  blobs: BlobStore;
  logger?: ServiceLogger;
};

type RouteTarget =
  | { kind: 'siteRedirect'; slug: string }
  | { kind: 'versionRedirect'; slug: string; version: number }
  | { kind: 'currentFile'; slug: string; relativePath: string | null }
  | { kind: 'versionFile'; slug: string; version: number; relativePath: string | null }
  | { kind: 'notFound' };

const NOT_FOUND = 'Not Found';
const INTERNAL_ERROR = 'Internal Server Error';

function rawPathname(url: string): string {
  const query = url.indexOf('?');
  return query === -1 ? url : url.slice(0, query);
}

function decodeSegment(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.length === 0) return null;
  if (decoded === '.' || decoded === '..') return null;
  if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) return null;
  for (let i = 0; i < decoded.length; i += 1) {
    const code = decoded.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return decoded;
}

function parseVersionSegment(raw: string): number | null {
  if (!/^[1-9][0-9]*$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

function parseTarget(rawPath: string): RouteTarget {
  if (rawPath.startsWith('/s/')) {
    const rest = rawPath.slice(3);
    if (rest.length === 0) return { kind: 'notFound' };
    const trailingSlash = rest.endsWith('/');
    const body = trailingSlash ? rest.slice(0, -1) : rest;
    const rawSegments = body.split('/');
    if (rawSegments.some((segment) => segment.length === 0)) return { kind: 'notFound' };
    const segments: string[] = [];
    for (const rawSegment of rawSegments) {
      const decoded = decodeSegment(rawSegment);
      if (decoded === null) return { kind: 'notFound' };
      segments.push(decoded);
    }
    const slug = segments[0];
    if (slug === undefined) return { kind: 'notFound' };

    if (!trailingSlash && segments.length === 1) {
      return { kind: 'siteRedirect', slug };
    }
    if (trailingSlash) {
      const dirSegments = segments.slice(1);
      if (dirSegments.length === 0) {
        return { kind: 'currentFile', slug, relativePath: null };
      }
      return {
        kind: 'currentFile',
        slug,
        relativePath: `${dirSegments.join('/')}/index.html`,
      };
    }
    return {
      kind: 'currentFile',
      slug,
      relativePath: segments.slice(1).join('/'),
    };
  }

  if (rawPath.startsWith('/v/')) {
    const rest = rawPath.slice(3);
    if (rest.length === 0) return { kind: 'notFound' };
    const trailingSlash = rest.endsWith('/');
    const body = trailingSlash ? rest.slice(0, -1) : rest;
    const rawSegments = body.split('/');
    if (rawSegments.some((segment) => segment.length === 0)) return { kind: 'notFound' };
    const segments: string[] = [];
    for (const rawSegment of rawSegments) {
      const decoded = decodeSegment(rawSegment);
      if (decoded === null) return { kind: 'notFound' };
      segments.push(decoded);
    }
    const slug = segments[0];
    const rawVersion = segments[1];
    if (slug === undefined || rawVersion === undefined) return { kind: 'notFound' };
    const version = parseVersionSegment(rawVersion);
    if (version === null) return { kind: 'notFound' };

    if (!trailingSlash && segments.length === 2) {
      return { kind: 'versionRedirect', slug, version };
    }
    if (trailingSlash) {
      const dirSegments = segments.slice(2);
      if (dirSegments.length === 0) {
        return { kind: 'versionFile', slug, version, relativePath: null };
      }
      return {
        kind: 'versionFile',
        slug,
        version,
        relativePath: `${dirSegments.join('/')}/index.html`,
      };
    }
    return {
      kind: 'versionFile',
      slug,
      version,
      relativePath: segments.slice(2).join('/'),
    };
  }

  return { kind: 'notFound' };
}

function matchesEtag(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  return raw.split(',').some((part) => {
    const token = part.trim();
    return token === '*' || token === etag || token === `W/${etag}`;
  });
}

function notFound(reply: FastifyReply): FastifyReply {
  return reply.code(404).header('Content-Type', 'text/plain; charset=utf-8').send(NOT_FOUND);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function formatPublishedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

export function renderPublicHomepage(sites: SiteSummary[]): string {
  const sorted = [...sites].sort(
    (left, right) =>
      right.publishedAt.localeCompare(left.publishedAt) ||
      left.slug.localeCompare(right.slug),
  );
  const rows = sorted
    .map(
      (site) => `<tr>
  <td data-label="站点名称"><a href="/s/${encodeURIComponent(site.slug)}/" target="_blank" rel="noopener noreferrer">${escapeHtml(site.name)}</a></td>
  <td data-label="发布时间"><time datetime="${escapeHtml(site.publishedAt)}">${escapeHtml(formatPublishedAt(site.publishedAt))}</time></td>
</tr>`,
    )
    .join('\n');
  const body =
    rows.length > 0
      ? rows
      : '<tr class="empty-row"><td colspan="2" class="empty"><span class="empty-icon" aria-hidden="true">＋</span><span class="empty-title">暂无站点</span><span class="empty-text">在管理台发布第一个站点后，会按发布时间倒序出现在这里。</span></td></tr>';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>站点目录</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #edf2ef;
      --surface: #ffffff;
      --surface-muted: #f6f9f7;
      --surface-tint: #eef5f2;
      --ink: #13201d;
      --ink-soft: #2e3f3a;
      --muted: #5d6e68;
      --line: #d6e0db;
      --line-strong: #b0c0ba;
      --accent: #0b6b5f;
      --accent-strong: #084f46;
      --accent-bright: #12a090;
      --accent-soft: #e0f1ec;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
      --mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      color: var(--ink);
      background:
        radial-gradient(1100px 520px at 12% -12%, rgba(18, 160, 144, 0.16), transparent 62%),
        radial-gradient(900px 460px at 92% 0%, rgba(11, 107, 95, 0.09), transparent 58%),
        var(--bg);
      font-family: var(--sans);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    main { max-width: 1040px; margin: 0 auto; padding: 48px 24px 64px; }
    .masthead {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 24px;
    }
    .brand { display: flex; align-items: center; gap: 14px; min-width: 0; }
    .brand-mark {
      display: grid;
      place-items: center;
      flex: none;
      width: 48px;
      height: 48px;
      color: #ffffff;
      background: linear-gradient(140deg, var(--accent-bright), var(--accent-strong));
      border-radius: 14px;
      box-shadow: 0 8px 18px -10px rgba(8, 79, 70, 0.9);
      font-family: var(--mono);
      font-size: 1.25rem;
      font-weight: 700;
      letter-spacing: -0.04em;
    }
    h1 { margin: 0; font-size: 2rem; line-height: 1.2; letter-spacing: -0.03em; font-weight: 750; }
    .subtitle { margin: 4px 0 0; color: var(--muted); font-family: var(--mono); font-size: 0.74rem; letter-spacing: 0.02em; }
    .admin-link {
      flex: none;
      padding: 8px 14px;
      color: var(--accent-strong);
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 10px;
      font-size: 0.82rem;
      font-weight: 650;
      text-decoration: none;
      transition: background-color 150ms ease, border-color 150ms ease, color 150ms ease;
    }
    .admin-link:hover { color: #ffffff; background: var(--accent); border-color: var(--accent); }
    .table-card {
      overflow: hidden;
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 18px;
      box-shadow: 0 18px 44px -28px rgba(19, 32, 29, 0.35), 0 2px 8px rgba(19, 32, 29, 0.04);
    }
    .table-wrap { width: 100%; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; }
    th, td { padding: 15px 20px; text-align: left; border-bottom: 1px solid var(--line); }
    th {
      color: var(--muted);
      background: var(--surface-muted);
      font-family: var(--mono);
      font-size: 0.72rem;
      font-weight: 600;
      letter-spacing: 0.04em;
      white-space: nowrap;
    }
    tbody tr:last-child td { border-bottom: 0; }
    tbody tr { transition: background-color 120ms ease; }
    tbody tr:hover td { background: var(--surface-tint); }
    tbody td:first-child { font-weight: 700; }
    tbody td:last-child:not(.empty) { width: 250px; color: var(--muted); font-family: var(--mono); font-size: 0.78rem; white-space: nowrap; }
    a { color: var(--accent); text-decoration-thickness: 1px; text-underline-offset: 3px; }
    a:hover { color: var(--accent-strong); }
    a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .empty-row td { width: auto; padding: 0; white-space: normal; }
    .empty {
      display: grid;
      justify-items: center;
      gap: 6px;
      padding: 44px 20px;
      color: var(--muted);
      text-align: center;
      font-weight: 400;
      white-space: normal;
    }
    .empty-row:hover td { background: transparent; }
    .empty-icon {
      display: grid;
      place-items: center;
      width: 40px;
      height: 40px;
      margin-bottom: 4px;
      color: var(--accent-strong);
      background: var(--accent-soft);
      border-radius: 50%;
      font-family: var(--mono);
      font-size: 1rem;
      font-weight: 700;
    }
    .empty-title { color: var(--ink-soft); font-size: 0.94rem; font-weight: 700; }
    .empty-text { max-width: 30em; font-size: 0.82rem; line-height: 1.5; }
    .foot { margin-top: 18px; color: var(--muted); font-family: var(--mono); font-size: 0.7rem; text-align: center; letter-spacing: 0.02em; }
    @media (max-width: 640px) {
      main { padding: 28px 16px 44px; }
      h1 { font-size: 1.55rem; }
      .masthead { margin-bottom: 18px; }
      .brand-mark { width: 42px; height: 42px; border-radius: 12px; font-size: 1.1rem; }
      .table-card { border-radius: 14px; }
      table, tbody, tr, td { display: block; width: 100%; }
      thead { display: none; }
      tbody tr { padding: 8px 14px; }
      td {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 14px;
        padding: 8px 0;
        border-bottom: 1px dashed var(--line);
        text-align: right;
        white-space: normal;
      }
      tbody tr td:last-child:not(.empty) { width: 100%; border-bottom: 0; }
      td::before {
        content: attr(data-label);
        flex: none;
        color: var(--muted);
        font-family: var(--mono);
        font-size: 0.68rem;
        text-align: left;
      }
      td.empty { display: grid; width: auto; padding: 32px 8px; white-space: normal; }
      td.empty::before { content: none; }
    }
    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; }
    }
  </style>
</head>
<body>
  <main>
    <header class="masthead">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">H</span>
        <div>
          <h1>站点目录</h1>
          <p class="subtitle">共 ${sorted.length} 个站点 · 按发布时间倒序</p>
        </div>
      </div>
      <a class="admin-link" href="/admin/">管理台</a>
    </header>
    <section class="table-card" aria-label="站点列表">
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th scope="col">站点名称</th><th scope="col">发布时间</th></tr>
          </thead>
          <tbody>
${body}
          </tbody>
        </table>
      </div>
    </section>
    <p class="foot">静态站点托管 · 每次发布生成不可变版本</p>
  </main>
</body>
</html>`;
}

export function registerPublicRoutes(app: FastifyInstance, options: PublicAppOptions): void {
  const { service, blobs } = options;
  const logger = options.logger ?? console;

  const sendFile = async (
    req: FastifyRequest,
    reply: FastifyReply,
    manifest: ManifestFile,
    cacheControl: string,
    recheck: () => ResolvedVersion | null,
  ): Promise<void> => {
    const etag = `"${manifest.blobHash}"`;
    let handle;
    try {
      handle = await blobs.openBlob(manifest.blobHash);
    } catch (error) {
      logger.error('failed to open blob for static response', error);
      if (recheck() === null) {
        notFound(reply);
      } else {
        reply
          .code(500)
          .header('Content-Type', 'text/plain; charset=utf-8')
          .send(INTERNAL_ERROR);
      }
      return;
    }

    if (matchesEtag(req.headers['if-none-match'], etag)) {
      await handle.close().catch(() => undefined);
      reply
        .code(304)
        .header('ETag', etag)
        .header('Cache-Control', cacheControl)
        .send();
      return;
    }

    const headers = {
      'Content-Type': manifest.contentType,
      'Content-Length': String(manifest.size),
      'X-Content-Type-Options': 'nosniff',
      ETag: etag,
      'Cache-Control': cacheControl,
    };

    if (req.method === 'HEAD') {
      await handle.close().catch(() => undefined);
      reply.hijack();
      reply.raw.writeHead(200, headers);
      reply.raw.end();
      return;
    }

    reply.hijack();
    reply.raw.writeHead(200, headers);
    const stream = handle.createReadStream({ autoClose: true });
    try {
      await pipeline(stream, reply.raw);
    } catch (error) {
      logger.error('failed while streaming blob', error);
      if (!reply.raw.destroyed) reply.raw.destroy();
      await handle.close().catch(() => undefined);
    }
  };

  app.route({
    method: ['GET', 'HEAD'],
    url: '/*',
    handler: async (req, reply) => {
      try {
        const rawPath = rawPathname(req.url);
        if (rawPath === '/') {
          return reply
            .code(200)
            .header('Content-Type', 'text/html; charset=utf-8')
            .header('Cache-Control', 'no-cache')
            .send(renderPublicHomepage(service.listSites()));
        }

        const target = parseTarget(rawPath);

        switch (target.kind) {
          case 'notFound':
            return notFound(reply);
          case 'siteRedirect': {
            const current = service.resolveCurrent(target.slug);
            if (!current) return notFound(reply);
            return reply.code(308).header('Location', `/s/${target.slug}/`).send();
          }
          case 'versionRedirect': {
            const resolved = service.resolveVersion(target.slug, target.version);
            if (!resolved) return notFound(reply);
            return reply
              .code(308)
              .header('Location', `/v/${target.slug}/${target.version}/`)
              .send();
          }
          case 'currentFile': {
            const resolved = service.resolveCurrent(target.slug);
            if (!resolved) return notFound(reply);
            const relativePath = target.relativePath ?? resolved.entryPath;
            const manifest = service.findFile(resolved.versionId, relativePath);
            if (!manifest) return notFound(reply);
            await sendFile(req, reply, manifest, 'no-cache', () =>
              service.resolveCurrent(target.slug),
            );
            return;
          }
          case 'versionFile': {
            const resolved = service.resolveVersion(target.slug, target.version);
            if (!resolved) return notFound(reply);
            const relativePath = target.relativePath ?? resolved.entryPath;
            const manifest = service.findFile(resolved.versionId, relativePath);
            if (!manifest) return notFound(reply);
            await sendFile(
              req,
              reply,
              manifest,
              'public, max-age=31536000, immutable',
              () => service.resolveVersion(target.slug, target.version),
            );
            return;
          }
        }
      } catch (error) {
        logger.error('unexpected error in public app', error);
        if (reply.sent || reply.raw.headersSent) return;
        return reply
          .code(500)
          .header('Content-Type', 'text/plain; charset=utf-8')
          .send(INTERNAL_ERROR);
      }
    },
  });
}
