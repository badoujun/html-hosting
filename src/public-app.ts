import { pipeline } from 'node:stream/promises';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { BlobStore } from './blobs.js';
import type { ManifestFile, ResolvedVersion, ServiceLogger, SiteService } from './service.js';

export type PublicAppOptions = {
  service: SiteService;
  blobs: BlobStore;
  logger?: ServiceLogger;
};

type RouteTarget =
  | { kind: 'health' }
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
  if (rawPath === '/healthz') return { kind: 'health' };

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

export function createPublicApp(options: PublicAppOptions): FastifyInstance {
  const { service, blobs } = options;
  const logger = options.logger ?? console;
  const app = Fastify({
    logger: false,
    exposeHeadRoutes: false,
  });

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
        const target = parseTarget(rawPath);

        switch (target.kind) {
          case 'health':
            return reply.code(200).header('Content-Type', 'application/json; charset=utf-8').send({
              status: 'ok',
            });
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

  app.setNotFoundHandler((_req, reply) => {
    return reply.code(404).header('Content-Type', 'text/plain; charset=utf-8').send(NOT_FOUND);
  });

  app.setErrorHandler((error, _req, reply) => {
    logger.error('unhandled error in public app', error);
    return reply.code(500).header('Content-Type', 'text/plain; charset=utf-8').send(INTERNAL_ERROR);
  });

  return app;
}
