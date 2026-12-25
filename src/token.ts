import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export type ResolvedToken = {
  token: string;
  fromEnvironment: boolean;
};

export function validateHostingToken(token: string): void {
  if (token.length === 0 || !/^[\x21-\x7e]+$/.test(token)) {
    throw new Error('HOSTING_TOKEN must be non-empty visible ASCII without whitespace');
  }
}

export async function resolveToken(dataDir: string, envToken?: string): Promise<ResolvedToken> {
  if (envToken !== undefined) {
    validateHostingToken(envToken);
    return { token: envToken, fromEnvironment: true };
  }

  const tokenPath = join(dataDir, 'token');
  let existing: string | null = null;
  try {
    existing = (await readFile(tokenPath, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  if (existing !== null && existing.length > 0) {
    await chmod(tokenPath, 0o600);
    return { token: existing, fromEnvironment: false };
  }

  const token = randomBytes(32).toString('base64url');
  const tempPath = join(dataDir, `.token-${randomUUID()}`);
  const handle = await open(tempPath, 'wx', 0o600);
  try {
    await handle.writeFile(token, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await chmod(tempPath, 0o600);
    await rename(tempPath, tokenPath);
    await chmod(tokenPath, 0o600);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }

  return { token, fromEnvironment: false };
}

export function safeTokenEquals(provided: string, expected: string): boolean {
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export function isAuthorizedHeader(header: string | string[] | undefined, expected: string): boolean {
  if (typeof header !== 'string') return false;
  const match = /^Bearer +([^\s]+)$/i.exec(header);
  if (!match) return false;
  const provided = match[1];
  if (provided === undefined) return false;
  return safeTokenEquals(provided, expected);
}
