import { randomToken } from './crypto.js';

const schema = [
  `CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY CHECK (id = 1), data_key TEXT NOT NULL,
    initialized INTEGER NOT NULL DEFAULT 0, password_hash TEXT,
    generation INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, expires INTEGER NOT NULL, generation INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS login_attempts (
    client TEXT NOT NULL, window INTEGER NOT NULL, hits INTEGER NOT NULL,
    PRIMARY KEY (client, window)
  )`,
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, github_id TEXT NOT NULL UNIQUE, login TEXT NOT NULL,
    token TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS repositories (
    id TEXT PRIMARY KEY, github_id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL REFERENCES accounts(id),
    full_name TEXT NOT NULL, branch TEXT NOT NULL, origin TEXT NOT NULL, mode TEXT NOT NULL,
    configured INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS machines (
    id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repositories(id),
    run_id TEXT, workflow_ref TEXT NOT NULL, origin TEXT NOT NULL, state TEXT NOT NULL,
    detail TEXT, auth TEXT, connection TEXT, last_check INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (repo_id, run_id)
  )`,
  `CREATE INDEX IF NOT EXISTS machines_state ON machines(state, created_at)`
];

export async function initialize(db) {
  try {
    return await db.prepare('SELECT * FROM settings WHERE id = 1').first() ?? await create(db);
  } catch (error) {
    if (!String(error).includes('no such table')) throw error;
    return create(db);
  }
}

async function create(db) {
  await db.batch([
    ...schema.map(sql => db.prepare(sql)),
    db.prepare('INSERT OR IGNORE INTO settings (id, data_key) VALUES (1, ?)').bind(randomToken())
  ]);
  return db.prepare('SELECT * FROM settings WHERE id = 1').first();
}

export async function all(db, sql, ...values) {
  const { results } = await db.prepare(sql).bind(...values).all();
  return results;
}
