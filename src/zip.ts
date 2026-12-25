import * as yauzl from 'yauzl';
import { AppError, isAppError } from './errors.js';
import type { InputFile } from './service.js';
import {
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_VERSION_BYTES,
  validatePath,
} from './validate.js';

function archiveError(): AppError {
  return new AppError('INVALID_ARCHIVE', 'invalid zip archive');
}

export async function extractZip(buffer: Buffer): Promise<InputFile[]> {
  let zip: yauzl.ZipFile;
  try {
    zip = await yauzl.fromBufferPromise(buffer, {
      lazyEntries: true,
      decodeStrings: true,
      validateEntrySizes: true,
    });
  } catch {
    throw archiveError();
  }

  const files: InputFile[] = [];
  const seen = new Set<string>();
  let fileCount = 0;
  let totalBytes = 0;

  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.isEncrypted()) {
        throw new AppError('INVALID_ARCHIVE', 'encrypted zip entries are not supported');
      }
      if (entry.fileName.endsWith('/')) {
        continue;
      }

      const path = validatePath(entry.fileName);
      if (seen.has(path)) {
        throw new AppError('INVALID_PATH', `duplicate file path: ${path}`);
      }
      seen.add(path);
      fileCount += 1;
      if (fileCount > MAX_FILES) {
        throw new AppError('TOO_MANY_FILES', `a version may contain at most ${MAX_FILES} files`);
      }
      if (entry.uncompressedSize > MAX_FILE_BYTES) {
        throw new AppError('FILE_TOO_LARGE', `file exceeds ${MAX_FILE_BYTES} bytes`);
      }
      if (totalBytes + entry.uncompressedSize > MAX_VERSION_BYTES) {
        throw new AppError('VERSION_TOO_LARGE', `version exceeds ${MAX_VERSION_BYTES} bytes`);
      }

      let stream;
      try {
        stream = await zip.openReadStreamPromise(entry);
      } catch {
        throw archiveError();
      }

      const chunks: Buffer[] = [];
      let fileSize = 0;
      try {
        for await (const chunk of stream) {
          const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          fileSize += data.length;
          if (fileSize > MAX_FILE_BYTES) {
            stream.destroy();
            throw new AppError('FILE_TOO_LARGE', `file exceeds ${MAX_FILE_BYTES} bytes`);
          }
          totalBytes += data.length;
          if (totalBytes > MAX_VERSION_BYTES) {
            stream.destroy();
            throw new AppError('VERSION_TOO_LARGE', `version exceeds ${MAX_VERSION_BYTES} bytes`);
          }
          chunks.push(data);
        }
      } catch (error) {
        if (isAppError(error)) throw error;
        throw archiveError();
      }

      files.push({ path, data: Buffer.concat(chunks, fileSize) });
    }
  } catch (error) {
    if (isAppError(error)) throw error;
    throw archiveError();
  } finally {
    if (zip.isOpen) {
      try {
        zip.close();
      } catch {
        // Already closed by autoClose.
      }
    }
  }

  if (files.length === 0) {
    throw new AppError('EMPTY_VERSION', 'a version must contain at least one file');
  }
  return files;
}
