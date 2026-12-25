import { AppError } from './errors.js';

export const MAX_FILES = 200;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_VERSION_BYTES = 25 * 1024 * 1024;
export const MAX_REQUEST_BYTES = 48 * 1024 * 1024;
export const MAX_MESSAGE_CHARS = 500;
export const MAX_NAME_CHARS = 100;

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type ValidatedFile = { path: string; data: Uint8Array };

export function validateSlug(slug: unknown): string {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    throw new AppError('INVALID_SLUG', 'slug must match ^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$');
  }
  return slug;
}

export function validateName(name: unknown): string {
  if (typeof name !== 'string') {
    throw new AppError('INVALID_INPUT', 'site name is required');
  }
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new AppError('INVALID_INPUT', 'site name is required');
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code === 0 || code < 0x20 || code === 0x7f) {
      throw new AppError('INVALID_INPUT', 'site name must not contain control characters');
    }
  }
  if ([...trimmed].length > MAX_NAME_CHARS) {
    throw new AppError('INVALID_INPUT', `site name must be at most ${MAX_NAME_CHARS} characters`);
  }
  return trimmed;
}

export function slugBaseFromName(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return base.length > 0 ? base : 'site';
}

export function validatePath(path: unknown): string {
  if (typeof path !== 'string') {
    throw new AppError('INVALID_PATH', 'file path must be a string');
  }
  if (path.length === 0) {
    throw new AppError('INVALID_PATH', 'file path must not be empty');
  }
  if (Buffer.byteLength(path, 'utf8') > 1024) {
    throw new AppError('INVALID_PATH', 'file path must be at most 1024 bytes');
  }
  if (path.startsWith('/')) {
    throw new AppError('INVALID_PATH', 'file path must be relative');
  }
  if (path.endsWith('/')) {
    throw new AppError('INVALID_PATH', 'file path must not end with a slash');
  }
  if (path.includes('//')) {
    throw new AppError('INVALID_PATH', 'file path must not contain empty segments');
  }
  if (path.includes('\\')) {
    throw new AppError('INVALID_PATH', 'file path must not contain backslashes');
  }
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code === 0 || code < 0x20 || code === 0x7f) {
      throw new AppError('INVALID_PATH', 'file path must not contain control characters');
    }
  }
  const segments = path.split('/');
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new AppError('INVALID_PATH', 'file path must not contain dot segments');
    }
    if (Buffer.byteLength(segment, 'utf8') > 255) {
      throw new AppError('INVALID_PATH', 'file path segment must be at most 255 bytes');
    }
  }
  return path;
}

export function validatePublishFiles(files: unknown): { totalBytes: number; paths: Set<string> } {
  if (!Array.isArray(files)) {
    throw new AppError('INVALID_INPUT', 'files must be an array');
  }
  if (files.length === 0) {
    throw new AppError('EMPTY_VERSION', 'a version must contain at least one file');
  }
  if (files.length > MAX_FILES) {
    throw new AppError('TOO_MANY_FILES', `a version may contain at most ${MAX_FILES} files`);
  }
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const file of files) {
    if (typeof file !== 'object' || file === null) {
      throw new AppError('INVALID_INPUT', 'each file must be an object');
    }
    const candidate = file as { path?: unknown; data?: unknown };
    const path = validatePath(candidate.path);
    if (seen.has(path)) {
      throw new AppError('INVALID_PATH', `duplicate file path: ${path}`);
    }
    if (!(candidate.data instanceof Uint8Array)) {
      throw new AppError('INVALID_INPUT', 'file data must be bytes');
    }
    const size = candidate.data.byteLength;
    if (size > MAX_FILE_BYTES) {
      throw new AppError('FILE_TOO_LARGE', `file exceeds ${MAX_FILE_BYTES} bytes`);
    }
    totalBytes += size;
    if (totalBytes > MAX_VERSION_BYTES) {
      throw new AppError('VERSION_TOO_LARGE', `version exceeds ${MAX_VERSION_BYTES} bytes`);
    }
    seen.add(path);
  }
  return { totalBytes, paths: seen };
}

export function resolveEntry(entry: unknown, paths: Set<string>): string {
  if (entry === undefined || entry === null) {
    entry = 'index.html';
  }
  if (typeof entry !== 'string') {
    throw new AppError('INVALID_ENTRY', 'entry must be a root-level .html or .htm file');
  }
  let valid = entry.length > 0;
  if (valid) {
    if (entry.includes('/') || entry.includes('\\')) valid = false;
    for (let i = 0; i < entry.length && valid; i += 1) {
      const code = entry.charCodeAt(i);
      if (code === 0 || code < 0x20 || code === 0x7f) valid = false;
    }
    if (entry === '.' || entry === '..') valid = false;
    if (!/^.+\.html?$/i.test(entry)) valid = false;
  }
  if (!valid) {
    throw new AppError('INVALID_ENTRY', 'entry must be a root-level .html or .htm file');
  }
  if (!paths.has(entry)) {
    throw new AppError('ENTRY_NOT_FOUND', `entry file not found: ${entry}`);
  }
  return entry;
}

export function validateMessage(message: unknown): string | null {
  if (message === undefined || message === null) return null;
  if (typeof message !== 'string') {
    throw new AppError('INVALID_INPUT', 'message must be a string');
  }
  const trimmed = message.trim();
  if (trimmed.length === 0) return null;
  if ([...trimmed].length > MAX_MESSAGE_CHARS) {
    throw new AppError('INVALID_INPUT', `message must be at most ${MAX_MESSAGE_CHARS} characters`);
  }
  return trimmed;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
};

export function mimeTypeForPath(path: string): string {
  const slash = path.lastIndexOf('/');
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const ext = base.slice(dot + 1).toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? 'application/octet-stream';
}
