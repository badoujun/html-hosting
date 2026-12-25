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
  <td><a href="/s/${encodeURIComponent(site.slug)}/" target="_blank" rel="noopener noreferrer">${escapeHtml(site.name)}</a></td>
  <td><time datetime="${escapeHtml(site.publishedAt)}">${escapeHtml(formatPublishedAt(site.publishedAt))}</time></td>
</tr>`,
    )
    .join('\n');
  const body =
    rows.length > 0
      ? rows
      : '<tr><td colspan="2" class="empty">暂无站点</td></tr>';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>站点目录</title>
  <style>
    :root {
      color-scheme: light;
      --paper: #edf0ef;
      --surface: #fbfcfb;
      --ink: #15211f;
      --muted: #586763;
      --line: #c6d1ce;
      --accent: #0e665c;
      --accent-strong: #0a4e46;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
      --mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background: var(--paper);
      color: var(--ink);
      font-family: var(--sans);
      line-height: 1.5;
    }
    main { max-width: 920px; margin: 0 auto; padding: 40px 24px 56px; }
    header { padding-bottom: 18px; border-bottom: 2px solid var(--ink); }
    h1 { margin: 0; font-size: 1.9rem; line-height: 1.15; letter-spacing: -0.02em; }
    .subtitle { margin: 6px 0 0; color: var(--muted); font-family: var(--mono); font-size: 0.8rem; }
    .table-wrap { margin-top: 20px; background: var(--surface); border: 1px solid var(--line); border-top: 3px solid var(--ink); overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; }
    th, td { padding: 14px 16px; text-align: left; border-bottom: 1px solid var(--line); }
    th { color: var(--muted); font-size: 0.82rem; font-weight: 600; white-space: nowrap; border-bottom-color: var(--line); }
    tbody tr:last-child td { border-bottom: 0; }
    tbody tr:hover td { background: #eef6f3; }
    td:first-child { font-weight: 700; }
    td:last-child { width: 230px; color: var(--muted); font-family: var(--mono); font-size: 0.82rem; white-space: nowrap; }
    a { color: var(--accent); text-decoration-thickness: 1px; text-underline-offset: 3px; }
    a:hover { color: var(--accent-strong); }
    a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .empty { padding: 28px 16px; color: var(--muted); text-align: center; font-weight: 400; }
    @media (max-width: 560px) {
      main { padding: 24px 16px 40px; }
      h1 { font-size: 1.5rem; }
      th, td { padding: 12px 12px; }
      td:last-child { width: auto; white-space: normal; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>站点目录</h1>
      <p class="subtitle">共 ${sorted.length} 个站点，按发布时间倒序</p>
    </header>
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
