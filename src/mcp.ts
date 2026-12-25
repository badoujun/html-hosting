import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { AppError, isAppError } from './errors.js';
import type { InputFile, ServiceLogger, SiteService } from './service.js';

export function readPackageVersion(): string {
  try {
    const parsed = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function errorResult(error: unknown, logger: ServiceLogger): CallToolResult {
  if (isAppError(error)) {
    return {
      isError: true,
      content: [{ type: 'text', text: `${error.code}: ${error.message}` }],
    };
  }
  logger.error('unexpected error in MCP tool', error);
  return {
    isError: true,
    content: [{ type: 'text', text: 'INTERNAL: internal server error' }],
  };
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeContent(content: string, encoding: 'utf8' | 'base64'): Uint8Array {
  if (encoding === 'utf8') {
    return Buffer.from(content, 'utf8');
  }
  const cleaned = content.replace(/\s+/g, '');
  if (!BASE64_RE.test(cleaned)) {
    throw new AppError('INVALID_INPUT', 'invalid base64 content');
  }
  return Buffer.from(cleaned, 'base64');
}

const fileSchema = z.object({
  path: z.string(),
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']).optional(),
});

const publishSchema = z.object({
  name: z.string().optional(),
  slug: z.string().optional(),
  files: z.array(fileSchema).optional(),
  html: z.string().optional(),
  entry: z.string().optional(),
  message: z.string().optional(),
});

const listSitesSchema = z.object({});

const listVersionsSchema = z.object({
  slug: z.string(),
});

const rollbackSchema = z.object({
  slug: z.string(),
  version: z.number().int().positive(),
});

const deleteSchema = z.object({
  slug: z.string(),
});

export function createMcpServer(
  service: SiteService,
  version: string,
  logger: ServiceLogger = console,
): McpServer {
  const server = new McpServer({ name: 'static-html-hosting', version });

  server.registerTool(
    'publish_site',
    {
      description:
        'Publish a new immutable version of a static site. Provide `name` for the site display name; `slug` is optional and auto-generated from the name when omitted. Use `html` for a single HTML page, or `files` for a multi-file site. For binary files in `files`, set encoding to "base64" (default is "utf8"). The entry must be a root-level .html or .htm file present in the upload (default "index.html"). Limits: 200 files, 10 MiB per file, 25 MiB per version, message up to 500 characters. Publishing with an existing slug creates the next version and makes it current.',
      inputSchema: publishSchema,
    },
    async (args) => {
      try {
        const hasFiles = args.files !== undefined;
        const hasHtml = args.html !== undefined;
        if (hasFiles === hasHtml) {
          throw new AppError('INVALID_INPUT', 'provide exactly one of files or html');
        }

        let files: InputFile[];
        let entry = args.entry;
        if (hasHtml) {
          if (entry !== undefined && entry !== 'index.html') {
            throw new AppError(
              'INVALID_ENTRY',
              'entry must be index.html when html is provided',
            );
          }
          files = [
            { path: 'index.html', data: Buffer.from(args.html ?? '', 'utf8') },
          ];
        } else {
          files = (args.files ?? []).map((file) => ({
            path: file.path,
            data: decodeContent(file.content, file.encoding ?? 'utf8'),
          }));
        }

        const result = await service.publish({
          slug: args.slug,
          name: args.name,
          files,
          entry,
          message: args.message,
        });
        return jsonResult(result);
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );

  server.registerTool(
    'list_sites',
    {
      description:
        'List all published sites with their names, current versions, publish times and public URLs.',
      inputSchema: listSitesSchema,
    },
    async () => {
      try {
        return jsonResult({ sites: service.listSites() });
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );

  server.registerTool(
    'list_versions',
    {
      description:
        'List all immutable versions of a site in descending order, including the site name and which version is current.',
      inputSchema: listVersionsSchema,
    },
    async (args) => {
      try {
        return jsonResult(service.listVersions(args.slug));
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );

  server.registerTool(
    'rollback_site',
    {
      description:
        "Point a site's current version back to an existing version. No new version is created and no version history is deleted.",
      inputSchema: rollbackSchema,
    },
    async (args) => {
      try {
        return jsonResult(await service.rollback(args.slug, args.version));
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );

  server.registerTool(
    'delete_site',
    {
      description: 'Delete a site and all of its versions and files permanently.',
      inputSchema: deleteSchema,
    },
    async (args) => {
      try {
        await service.deleteSite(args.slug);
        return jsonResult({ deleted: true, slug: args.slug });
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );

  return server;
}
