import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type Db = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  current_version_id INTEGER REFERENCES versions(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  entry_path TEXT NOT NULL,
  message TEXT,
  total_bytes INTEGER NOT NULL,
  file_count INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(site_id, version)
);
CREATE TABLE IF NOT EXISTS version_files (
  version_id INTEGER NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  blob_hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  PRIMARY KEY (version_id, path)
);
CREATE INDEX IF NOT EXISTS idx_version_files_blob_hash ON version_files(blob_hash);
`;

export function openDatabase(dataDir: string): Db {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(join(dataDir, 'hosting.db'));
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    db.pragma('synchronous = NORMAL');
    db.exec(SCHEMA);
    const siteColumns = db.pragma('table_info(sites)') as Array<{ name: string }>;
    if (!siteColumns.some((column) => column.name === 'name')) {
      db.exec("ALTER TABLE sites ADD COLUMN name TEXT NOT NULL DEFAULT ''");
      db.exec("UPDATE sites SET name = slug WHERE name = ''");
    }
    db.pragma('user_version = 2');
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
