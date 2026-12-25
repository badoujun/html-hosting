import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from './errors.js';
import type { SiteService } from './service.js';
import { extractZip } from './zip.js';

export type AdminAssets = {
  indexHtml: Buffer;
  appJs: Buffer;
  styleCss: Buffer;
};

export type AdminAuthHook = (req: FastifyRequest, reply: FastifyReply) => Promise<void>;

export type AdminRouteOptions = {
  service: SiteService;
  assets: AdminAssets;
  authHook: AdminAuthHook;
};

export const ADMIN_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const ADMIN_ASSET_FILES = {
  indexHtml: 'index.html',
  appJs: 'app.js',
  styleCss: 'style.css',
} as const;

export async function loadAdminAssets(
  baseUrl: URL = new URL('../public/admin/', import.meta.url),
): Promise<AdminAssets> {
  const loaded: Partial<AdminAssets> = {};
  for (const key of Object.keys(ADMIN_ASSET_FILES) as Array<keyof AdminAssets>) {
    const fileUrl = new URL(ADMIN_ASSET_FILES[key], baseUrl);
    const path = fileURLToPath(fileUrl);
    try {
      loaded[key] = await readFile(fileUrl);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`missing admin asset: ${path} (${message})`);
    }
  }
  return loaded as AdminAssets;
}

function setAdminAssetHeaders(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Content-Security-Policy', ADMIN_CSP);
}

function uploadKind(filename: string): 'html' | 'zip' | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  return null;
}

export function registerAdminRoutes(app: FastifyInstance, options: AdminRouteOptions): void {
  const { service, assets, authHook } = options;

  app.get('/admin', async (_req, reply) => {
    setAdminAssetHeaders(reply);
    return reply.code(302).header('Location', '/admin/').send();
  });

  app.get('/admin/', async (_req, reply) => {
    setAdminAssetHeaders(reply);
    return reply.header('Content-Type', 'text/html; charset=utf-8').send(assets.indexHtml);
  });

  app.get('/admin/app.js', async (_req, reply) => {
    setAdminAssetHeaders(reply);
    return reply
      .header('Content-Type', 'text/javascript; charset=utf-8')
      .send(assets.appJs);
  });

  app.get('/admin/style.css', async (_req, reply) => {
    setAdminAssetHeaders(reply);
    return reply.header('Content-Type', 'text/css; charset=utf-8').send(assets.styleCss);
  });

  app.get('/admin/api/auth', { onRequest: authHook }, async (_req, reply) => {
    return reply.code(200).send({ authenticated: true });
  });

  app.get('/admin/api/sites', { onRequest: authHook }, async (_req, reply) => {
    return reply.code(200).send({ sites: service.listSites() });
  });

  app.get(
    '/admin/api/sites/:slug/versions',
    { onRequest: authHook },
    async (req, reply) => {
      const { slug } = req.params as { slug: string };
      return reply.code(200).send(service.listVersions(slug));
    },
  );

  const handlePublish = async (req: FastifyRequest, slug?: string) => {
    if (!req.isMultipart()) {
      throw new AppError('INVALID_INPUT', 'multipart/form-data is required');
    }

    let uploaded: { filename: string; buffer: Buffer } | null = null;
    let name: string | undefined;
    let entry: string | undefined;
    let message: string | undefined;

    for await (const part of req.parts()) {
      if (part.type === 'file') {
        if (part.fieldname !== 'file') {
          part.file.resume();
          throw new AppError('INVALID_INPUT', 'file field must be named "file"');
        }
        if (uploaded) {
          part.file.resume();
          throw new AppError('PAYLOAD_TOO_LARGE', 'only one file may be uploaded');
        }
        const buffer = await part.toBuffer();
        if (part.file.truncated) {
          throw new AppError('PAYLOAD_TOO_LARGE', 'payload too large');
        }
        uploaded = { filename: part.filename ?? '', buffer };
      } else {
        if (part.fieldnameTruncated || part.valueTruncated) {
          throw new AppError('PAYLOAD_TOO_LARGE', 'multipart field too large');
        }
        if (part.fieldname === 'name' && typeof part.value === 'string') {
          name = part.value;
        } else if (part.fieldname === 'entry' && typeof part.value === 'string') {
          entry = part.value;
        } else if (part.fieldname === 'message' && typeof part.value === 'string') {
          message = part.value;
        }
      }
    }

    if (!uploaded) {
      throw new AppError('INVALID_INPUT', 'a file field is required');
    }

    const kind = uploadKind(uploaded.filename);
    const effectiveName = name === '' ? undefined : name;
    const effectiveEntry = entry === '' ? undefined : entry;
    const effectiveMessage = message === '' ? undefined : message;

    if (kind === 'html') {
      if (effectiveEntry !== undefined && effectiveEntry !== 'index.html') {
        throw new AppError(
          'INVALID_ENTRY',
          'entry must be index.html for single HTML uploads',
        );
      }
      return service.publish({
        slug,
        name: effectiveName,
        files: [{ path: 'index.html', data: uploaded.buffer }],
        entry: effectiveEntry,
        message: effectiveMessage,
      });
    }

    if (kind === 'zip') {
      const files = await extractZip(uploaded.buffer);
      return service.publish({
        slug,
        name: effectiveName,
        files,
        entry: effectiveEntry,
        message: effectiveMessage,
      });
    }

    throw new AppError(
      'INVALID_INPUT',
      'file must have a .html, .htm, or .zip extension',
    );
  };

  app.post('/admin/api/sites/publish', { onRequest: authHook }, async (req, reply) => {
    const result = await handlePublish(req);
    return reply.code(200).send(result);
  });

  app.post(
    '/admin/api/sites/:slug/publish',
    { onRequest: authHook },
    async (req, reply) => {
      const { slug } = req.params as { slug: string };
      const result = await handlePublish(req, slug);
      return reply.code(200).send(result);
    },
  );

  app.post(
    '/admin/api/sites/:slug/rollback',
    { onRequest: authHook },
    async (req, reply) => {
      const { slug } = req.params as { slug: string };
      const body = req.body as { version?: unknown } | null | undefined;
      if (
        typeof body !== 'object' ||
        body === null ||
        Array.isArray(body) ||
        typeof body.version !== 'number' ||
        !Number.isInteger(body.version) ||
        body.version < 1
      ) {
        throw new AppError('INVALID_INPUT', 'version must be a positive integer');
      }
      const result = await service.rollback(slug, body.version);
      return reply.code(200).send(result);
    },
  );

  app.delete(
    '/admin/api/sites/:slug',
    { onRequest: authHook },
    async (req, reply) => {
      const { slug } = req.params as { slug: string };
      await service.deleteSite(slug);
      return reply.code(204).send();
    },
  );

}
