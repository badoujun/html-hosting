import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import {
  access,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { join } from 'node:path';

const BLOB_HASH_RE = /^[0-9a-f]{64}$/;

export class BlobStore {
  readonly dataDir: string;
  readonly blobsDir: string;
  readonly tmpDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.blobsDir = join(dataDir, 'blobs');
    this.tmpDir = join(dataDir, 'tmp');
    mkdirSync(this.blobsDir, { recursive: true });
    mkdirSync(this.tmpDir, { recursive: true });
  }

  pathFor(hash: string): string {
    if (!BLOB_HASH_RE.test(hash)) {
      throw new Error('invalid blob hash');
    }
    return join(this.blobsDir, hash.slice(0, 2), hash);
  }

  async writeBlob(hash: string, data: Uint8Array): Promise<void> {
    const target = this.pathFor(hash);
    try {
      await access(target);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const dir = join(this.blobsDir, hash.slice(0, 2));
    await mkdir(dir, { recursive: true });
    const tempPath = join(this.tmpDir, randomUUID());
    const handle = await open(tempPath, 'wx', 0o644);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }

    try {
      try {
        await access(target);
        await unlink(tempPath).catch(() => undefined);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      await rename(tempPath, target);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  async openBlob(hash: string) {
    return open(this.pathFor(hash), 'r');
  }

  async gc(referencedHashes: Set<string>): Promise<void> {
    await mkdir(this.blobsDir, { recursive: true });
    await mkdir(this.tmpDir, { recursive: true });

    for (const entry of await readdir(this.tmpDir)) {
      await rm(join(this.tmpDir, entry), { recursive: true, force: true });
    }

    for (const entry of await readdir(this.blobsDir, { withFileTypes: true })) {
      const entryPath = join(this.blobsDir, entry.name);
      if (!entry.isDirectory()) {
        await rm(entryPath, { recursive: true, force: true });
        continue;
      }
      for (const file of await readdir(entryPath, { withFileTypes: true })) {
        const filePath = join(entryPath, file.name);
        if (!file.isFile() || !referencedHashes.has(file.name)) {
          await rm(filePath, { recursive: true, force: true });
        }
      }
      try {
        await rmdir(entryPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOTEMPTY' && code !== 'ENOENT') throw error;
      }
    }
  }
}
