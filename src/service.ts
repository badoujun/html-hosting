import { createHash } from 'node:crypto';
import type { BlobStore } from './blobs.js';
import type { Db } from './db.js';
import { AppError } from './errors.js';
import {
  mimeTypeForPath,
  resolveEntry,
  slugBaseFromName,
  validateMessage,
  validateName,
  validatePublishFiles,
  validateSlug,
} from './validate.js';

export type InputFile = { path: string; data: Uint8Array };

export type PublishInput = {
  slug?: string;
  name?: string;
  files: InputFile[];
  entry?: string;
  message?: string;
};

export type PublishResult = {
  slug: string;
  name: string;
  version: number;
  entry: string;
  url: string;
  versionUrl: string;
  createdAt: string;
  fileCount: number;
  totalBytes: number;
  message: string | null;
};

export type SiteSummary = {
  name: string;
  slug: string;
  currentVersion: number;
  entry: string;
  publishedAt: string;
  updatedAt: string;
  url: string;
  versionUrl: string;
};

export type VersionSummary = {
  version: number;
  entry: string;
  createdAt: string;
  message: string | null;
  fileCount: number;
  totalBytes: number;
  current: boolean;
  url: string;
};

export type VersionList = {
  slug: string;
  name: string;
  currentVersion: number;
  versions: VersionSummary[];
};

export type RollbackResult = {
  slug: string;
  currentVersion: number;
  url: string;
};

export type ResolvedVersion = {
  versionId: number;
  version: number;
  entryPath: string;
};

export type ManifestFile = {
  blobHash: string;
  size: number;
  contentType: string;
};

export type ServiceLogger = {
  error: (...args: unknown[]) => void;
};

export type SiteServiceOptions = {
  db: Db;
  blobs: BlobStore;
  publicBaseUrl: string;
  logger?: ServiceLogger;
};

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const previous = this.tail;
    this.tail = previous.then(() => gate);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

type SiteRow = {
  id: number;
  slug: string;
  name: string;
  updated_at: string;
  current_version_id: number | null;
};

type VersionRow = {
  id: number;
  site_id: number;
  version: number;
  entry_path: string;
  message: string | null;
  total_bytes: number;
  file_count: number;
  created_at: string;
};

type PreparedFile = {
  path: string;
  blobHash: string;
  size: number;
  contentType: string;
};

export class SiteService {
  private readonly db: Db;
  private readonly blobs: BlobStore;
  private readonly publicBaseUrl: string;
  private readonly logger: ServiceLogger;
  private readonly mutex = new AsyncMutex();

  constructor(options: SiteServiceOptions) {
    this.db = options.db;
    this.blobs = options.blobs;
    this.publicBaseUrl = options.publicBaseUrl;
    this.logger = options.logger ?? console;
  }

  currentUrl(slug: string): string {
    return `${this.publicBaseUrl}/s/${slug}/`;
  }

  versionUrl(slug: string, version: number): string {
    return `${this.publicBaseUrl}/v/${slug}/${version}/`;
  }

  async publish(input: PublishInput): Promise<PublishResult> {
    const requestedSlug =
      input.slug === undefined ? undefined : validateSlug(input.slug);
    const requestedName =
      input.name === undefined ? undefined : validateName(input.name);
    const { totalBytes, paths } = validatePublishFiles(input.files);
    const entry = resolveEntry(input.entry, paths);
    const message = validateMessage(input.message);

    const prepared: PreparedFile[] = input.files.map((file) => ({
      path: file.path,
      blobHash: createHash('sha256').update(file.data).digest('hex'),
      size: file.data.byteLength,
      contentType: mimeTypeForPath(file.path),
    }));
    const blobsToWrite = new Map<string, Uint8Array>();
    for (let i = 0; i < prepared.length; i += 1) {
      const file = input.files[i];
      const meta = prepared[i];
      if (file && meta) blobsToWrite.set(meta.blobHash, file.data);
    }

    return this.mutex.runExclusive(async () => {
      for (const [hash, data] of blobsToWrite) {
        await this.blobs.writeBlob(hash, data);
      }

      const now = new Date().toISOString();
      const insertSite = this.db.prepare(
        'INSERT INTO sites (slug, name, created_at, updated_at, current_version_id) VALUES (?, ?, ?, ?, NULL)',
      );
      const findSite = this.db.prepare('SELECT id, name FROM sites WHERE slug = ?');
      const findSiteByName = this.db.prepare(
        'SELECT id, slug, name FROM sites WHERE name = ? ORDER BY id LIMIT 1',
      );
      const updateName = this.db.prepare('UPDATE sites SET name = ? WHERE id = ?');
      const nextVersionStmt = this.db.prepare(
        'SELECT COALESCE(MAX(version), 0) + 1 AS nextVersion FROM versions WHERE site_id = ?',
      );
      const insertVersion = this.db.prepare(
        'INSERT INTO versions (site_id, version, entry_path, message, total_bytes, file_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      const insertFile = this.db.prepare(
        'INSERT INTO version_files (version_id, path, blob_hash, size, content_type) VALUES (?, ?, ?, ?, ?)',
      );
      const updateCurrent = this.db.prepare(
        'UPDATE sites SET current_version_id = ?, updated_at = ? WHERE id = ?',
      );

      const commit = this.db.transaction(() => {
        let siteId: number;
        let slug: string;
        let name: string;

        if (requestedSlug !== undefined) {
          const existing = findSite.get(requestedSlug) as
            | { id: number; name: string }
            | undefined;
          if (existing) {
            siteId = existing.id;
            slug = requestedSlug;
            name = requestedName ?? existing.name;
            if (requestedName !== undefined && requestedName !== existing.name) {
              updateName.run(requestedName, siteId);
            }
          } else {
            if (requestedName === undefined) {
              throw new AppError('INVALID_INPUT', 'site name is required');
            }
            slug = requestedSlug;
            name = requestedName;
            const info = insertSite.run(slug, name, now, now);
            siteId = Number(info.lastInsertRowid);
          }
        } else {
          if (requestedName === undefined) {
            throw new AppError('INVALID_INPUT', 'site name is required');
          }
          const existingByName = findSiteByName.get(requestedName) as
            | { id: number; slug: string; name: string }
            | undefined;
          if (existingByName) {
            siteId = existingByName.id;
            slug = existingByName.slug;
            name = existingByName.name;
          } else {
            name = requestedName;
            slug = this.generateUniqueSlug(name);
            const info = insertSite.run(slug, name, now, now);
            siteId = Number(info.lastInsertRowid);
          }
        }

        const nextRow = nextVersionStmt.get(siteId) as { nextVersion: number };
        const version = nextRow.nextVersion;
        const info = insertVersion.run(
          siteId,
          version,
          entry,
          message,
          totalBytes,
          prepared.length,
          now,
        );
        const versionId = Number(info.lastInsertRowid);
        for (const file of prepared) {
          insertFile.run(versionId, file.path, file.blobHash, file.size, file.contentType);
        }
        updateCurrent.run(versionId, now, siteId);
        return { slug, name, version, versionId };
      });

      const { slug, name, version } = commit.immediate();
      return {
        slug,
        name,
        version,
        entry,
        url: this.currentUrl(slug),
        versionUrl: this.versionUrl(slug, version),
        createdAt: now,
        fileCount: prepared.length,
        totalBytes,
        message,
      };
    });
  }

  listSites(): SiteSummary[] {
    const rows = this.db
      .prepare(
        `SELECT s.name AS name, s.slug AS slug, v.version AS currentVersion,
                v.entry_path AS entry,
                (SELECT MAX(created_at) FROM versions WHERE site_id = s.id) AS publishedAt,
                s.updated_at AS updatedAt
         FROM sites s
         JOIN versions v ON v.id = s.current_version_id
         ORDER BY publishedAt DESC, s.slug ASC`,
      )
      .all() as Array<{
      name: string;
      slug: string;
      currentVersion: number;
      entry: string;
      publishedAt: string;
      updatedAt: string;
    }>;
    return rows.map((row) => ({
      name: row.name,
      slug: row.slug,
      currentVersion: row.currentVersion,
      entry: row.entry,
      publishedAt: row.publishedAt,
      updatedAt: row.updatedAt,
      url: this.currentUrl(row.slug),
      versionUrl: this.versionUrl(row.slug, row.currentVersion),
    }));
  }

  listVersions(slugInput: string): VersionList {
    const slug = validateSlug(slugInput);
    const site = this.db
      .prepare(
        `SELECT s.id AS id, s.name AS name, s.current_version_id AS currentVersionId,
                v.version AS currentVersion
         FROM sites s
         LEFT JOIN versions v ON v.id = s.current_version_id
         WHERE s.slug = ?`,
      )
      .get(slug) as
      | {
          id: number;
          name: string;
          currentVersionId: number | null;
          currentVersion: number | null;
        }
      | undefined;
    if (!site) {
      throw new AppError('SITE_NOT_FOUND', `site not found: ${slug}`);
    }
    const rows = this.db
      .prepare(
        `SELECT id, version, entry_path, message, created_at, file_count, total_bytes
         FROM versions
         WHERE site_id = ?
         ORDER BY version DESC`,
      )
      .all(site.id) as VersionRow[];
    return {
      slug,
      name: site.name,
      currentVersion: site.currentVersion ?? 0,
      versions: rows.map((row) => ({
        version: row.version,
        entry: row.entry_path,
        createdAt: row.created_at,
        message: row.message,
        fileCount: row.file_count,
        totalBytes: row.total_bytes,
        current: row.id === site.currentVersionId,
        url: this.versionUrl(slug, row.version),
      })),
    };
  }

  async rollback(slugInput: string, versionInput: number): Promise<RollbackResult> {
    const slug = validateSlug(slugInput);
    if (!Number.isInteger(versionInput) || versionInput < 1) {
      throw new AppError('INVALID_INPUT', 'version must be a positive integer');
    }
    return this.mutex.runExclusive(async () => {
      const site = this.db
        .prepare('SELECT id, slug, updated_at, current_version_id FROM sites WHERE slug = ?')
        .get(slug) as SiteRow | undefined;
      if (!site) {
        throw new AppError('SITE_NOT_FOUND', `site not found: ${slug}`);
      }
      const version = this.db
        .prepare('SELECT id FROM versions WHERE site_id = ? AND version = ?')
        .get(site.id, versionInput) as { id: number } | undefined;
      if (!version) {
        throw new AppError('VERSION_NOT_FOUND', `version not found: ${slug}@${versionInput}`);
      }
      const now = new Date().toISOString();
      this.db
        .prepare('UPDATE sites SET current_version_id = ?, updated_at = ? WHERE id = ?')
        .run(version.id, now, site.id);
      return { slug, currentVersion: versionInput, url: this.currentUrl(slug) };
    });
  }

  async deleteSite(slugInput: string): Promise<void> {
    const slug = validateSlug(slugInput);
    await this.mutex.runExclusive(async () => {
      const site = this.db.prepare('SELECT id FROM sites WHERE slug = ?').get(slug) as
        | { id: number }
        | undefined;
      if (!site) {
        throw new AppError('SITE_NOT_FOUND', `site not found: ${slug}`);
      }
      const remove = this.db.transaction(() => {
        this.db.prepare('DELETE FROM sites WHERE id = ?').run(site.id);
      });
      remove.immediate();
      try {
        await this.gcUnlocked();
      } catch (error) {
        this.logger.error('failed to garbage collect blobs after deleting site', error);
      }
    });
  }

  async gc(): Promise<void> {
    await this.mutex.runExclusive(async () => {
      await this.gcUnlocked();
    });
  }

  private async gcUnlocked(): Promise<void> {
    const rows = this.db
      .prepare('SELECT DISTINCT blob_hash FROM version_files')
      .all() as Array<{ blob_hash: string }>;
    const referenced = new Set(rows.map((row) => row.blob_hash));
    await this.blobs.gc(referenced);
  }

  private generateUniqueSlug(name: string): string {
    const base = slugBaseFromName(name);
    const find = this.db.prepare('SELECT 1 AS found FROM sites WHERE slug = ?');
    for (let n = 1; n < 10000; n += 1) {
      const suffix = n === 1 ? '' : `-${n}`;
      const candidate = `${base.slice(0, 63 - suffix.length)}${suffix}`;
      if (!find.get(candidate)) return candidate;
    }
    throw new AppError('INVALID_INPUT', 'could not generate a unique slug for site name');
  }

  resolveCurrent(slug: string): ResolvedVersion | null {
    if (typeof slug !== 'string' || slug.length === 0) return null;
    const row = this.db
      .prepare(
        `SELECT v.id AS versionId, v.version AS version, v.entry_path AS entryPath
         FROM sites s
         JOIN versions v ON v.id = s.current_version_id
         WHERE s.slug = ?`,
      )
      .get(slug) as ResolvedVersion | undefined;
    return row ?? null;
  }

  resolveVersion(slug: string, version: number): ResolvedVersion | null {
    if (typeof slug !== 'string' || slug.length === 0) return null;
    if (!Number.isInteger(version) || version < 1) return null;
    const row = this.db
      .prepare(
        `SELECT v.id AS versionId, v.version AS version, v.entry_path AS entryPath
         FROM versions v
         JOIN sites s ON s.id = v.site_id
         WHERE s.slug = ? AND v.version = ?`,
      )
      .get(slug, version) as ResolvedVersion | undefined;
    return row ?? null;
  }

  findFile(versionId: number, path: string): ManifestFile | null {
    const row = this.db
      .prepare(
        `SELECT blob_hash AS blobHash, size AS size, content_type AS contentType
         FROM version_files
         WHERE version_id = ? AND path = ?`,
      )
      .get(versionId, path) as ManifestFile | undefined;
    return row ?? null;
  }
}
