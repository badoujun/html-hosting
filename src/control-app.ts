import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { loadAdminAssets, registerAdminRoutes, type AdminAssets } from './admin.js';
import type { BlobStore } from './blobs.js';
import { AppError, errorBody, isAppError } from './errors.js';
import { createMcpServer, readPackageVersion } from './mcp.js';
import { registerPublicRoutes } from './public-app.js';
import type { ServiceLogger, SiteService } from './service.js';
import { isAuthorizedHeader } from './token.js';
import { MAX_REQUEST_BYTES, MAX_VERSION_BYTES } from './validate.js';

export type AppOptions = {
  service: SiteService;
  blobs: BlobStore;
  token: string;
  logger?: ServiceLogger;
  version?: string;
  adminAssets?: AdminAssets;
};

const UNAUTHORIZED_MESSAGE = 'missing or invalid bearer token';

export async function createApp(options: AppOptions): Promise<FastifyInstance> {
  const { service, blobs, token } = options;
  const logger = options.logger ?? console;
  const version = options.version ?? readPackageVersion();
  const assets = options.adminAssets ?? (await loadAdminAssets());

  const app = Fastify({
    logger: false,
    exposeHeadRoutes: false,
    bodyLimit: MAX_REQUEST_BYTES,
  });

  await app.register(multipart, {
    limits: {
      files: 1,
      fileSize: MAX_VERSION_BYTES,
      fields: 10,
      fieldSize: 4096,
    },
    throwFileSizeLimit: true,
  });

  app.addHook('onSend', async (req, reply, payload) => {
    const path = req.url.split('?')[0] ?? '';
    if (path === '/admin' || path.startsWith('/admin/')) {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });

  const requireBearer = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!isAuthorizedHeader(req.headers.authorization, token)) {
      reply
        .code(401)
        .header('WWW-Authenticate', 'Bearer')
        .header('Content-Type', 'application/json; charset=utf-8')
        .send(errorBody(new AppError('UNAUTHORIZED', UNAUTHORIZED_MESSAGE)));
    }
  };

  registerAdminRoutes(app, { service, assets, authHook: requireBearer });

  app.route({
    method: ['GET', 'HEAD'],
    url: '/healthz',
    handler: async (_req, reply) => {
      return reply.code(200).header('Content-Type', 'application/json; charset=utf-8').send({
        status: 'ok',
      });
    },
  });

  app.post(
    '/mcp',
    {
      onRequest: requireBearer,
      bodyLimit: MAX_REQUEST_BYTES,
    },
    async (req, reply) => {
      const server = createMcpServer(service, version, logger);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req.raw, reply.raw, req.body);
        reply.hijack();
      } catch (error) {
        logger.error('MCP request failed', error);
        if (reply.raw.headersSent) {
          if (!reply.raw.destroyed) reply.raw.destroy();
        } else if (!reply.sent) {
          reply
            .code(500)
            .header('Content-Type', 'application/json; charset=utf-8')
            .send(errorBody(new AppError('INTERNAL', 'internal server error')));
        }
      } finally {
        await transport.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }
    },
  );

  app.route({
    method: ['GET', 'DELETE'],
    url: '/mcp',
    onRequest: requireBearer,
    handler: async (_req, reply) => {
      return reply
        .code(405)
        .header('Allow', 'POST')
        .header('Content-Type', 'text/plain; charset=utf-8')
        .send('Method Not Allowed');
    },
  });

  registerPublicRoutes(app, { service, blobs, logger });

  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0] ?? '';
    if (path === '/admin' || path.startsWith('/admin/')) {
      reply.header('Cache-Control', 'no-store');
    }
    return reply
      .code(404)
      .header('Content-Type', 'application/json; charset=utf-8')
      .send(errorBody(new AppError('SITE_NOT_FOUND', 'route not found')));
  });

  app.setErrorHandler((error, req, reply) => {
    const path = req.url.split('?')[0] ?? '';
    if (path === '/admin' || path.startsWith('/admin/')) {
      reply.header('Cache-Control', 'no-store');
    }

    if (isAppError(error)) {
      return reply
        .code(error.status)
        .header('Content-Type', 'application/json; charset=utf-8')
        .send(errorBody(error));
    }

    const fastifyError = error as {
      code?: string;
      statusCode?: number;
      message?: string;
    };
    const code = fastifyError.code ?? '';
    if (
      fastifyError.statusCode === 413 ||
      code === 'FST_ERR_CTP_BODY_TOO_LARGE' ||
      code === 'FST_REQ_FILE_TOO_LARGE' ||
      code === 'FST_FILES_LIMIT' ||
      code === 'FST_FIELDS_LIMIT' ||
      code === 'FST_PARTS_LIMIT'
    ) {
      return reply
        .code(413)
        .header('Content-Type', 'application/json; charset=utf-8')
        .send(errorBody(new AppError('PAYLOAD_TOO_LARGE', 'payload too large')));
    }

    if (
      fastifyError.statusCode === 400 ||
      code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
      code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ||
      code === 'FST_ERR_VALIDATION' ||
      code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE'
    ) {
      return reply
        .code(400)
        .header('Content-Type', 'application/json; charset=utf-8')
        .send(errorBody(new AppError('INVALID_INPUT', 'invalid request')));
    }

    logger.error('unhandled error in control app', error);
    return reply
      .code(500)
      .header('Content-Type', 'application/json; charset=utf-8')
      .send(errorBody(new AppError('INTERNAL', 'internal server error')));
  });

  return app;
}
