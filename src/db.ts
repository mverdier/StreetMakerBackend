import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
export const GEOJSON_DIR = path.join(DATA_DIR, 'geojson');

fs.mkdirSync(GEOJSON_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'exports.db'));
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS exports (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    feature_count INTEGER NOT NULL,
    geometry_types TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    client_session_id TEXT,
    user_agent TEXT,
    file_path TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_exports_created_at ON exports(created_at);
`);