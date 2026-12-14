import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Local store: one SQLite file with an FTS5 index. Holds mail metadata, bodies,
 * contacts, identity links, memory notes and drafts. Never holds credentials:
 * those live in the encrypted vault file.
 */
const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  aliases TEXT NOT NULL DEFAULT '[]',
  settings TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  last_sync_at TEXT,
  last_sync_status TEXT,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS sync_state (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  cursor TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  ref TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  provider_thread_id TEXT,
  rfc_message_id TEXT,
  in_reply_to TEXT,
  conversation_id TEXT NOT NULL,
  from_email TEXT NOT NULL,
  from_norm TEXT NOT NULL,
  from_name TEXT NOT NULL DEFAULT '',
  reply_to TEXT NOT NULL DEFAULT '[]',
  to_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  date TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  labels TEXT NOT NULL DEFAULT '[]',
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  list_unsubscribe INTEGER NOT NULL DEFAULT 0,
  has_attachments INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL,
  category TEXT,
  categories TEXT NOT NULL DEFAULT '[]',
  priority TEXT,
  priority_score REAL,
  intel_reasons TEXT NOT NULL DEFAULT '[]',
  ingested_at TEXT NOT NULL,
  UNIQUE (account_id, provider_id)
);
CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_msg_rfc ON messages(rfc_message_id);
CREATE INDEX IF NOT EXISTS idx_msg_date ON messages(date);
CREATE INDEX IF NOT EXISTS idx_msg_from ON messages(from_norm);
CREATE INDEX IF NOT EXISTS idx_msg_thread ON messages(account_id, provider_thread_id);

CREATE TABLE IF NOT EXISTS message_refs (
  message_ref TEXT NOT NULL REFERENCES messages(ref) ON DELETE CASCADE,
  rfc_id TEXT NOT NULL,
  PRIMARY KEY (message_ref, rfc_id)
);
CREATE INDEX IF NOT EXISTS idx_refs_rfc ON message_refs(rfc_id);

CREATE TABLE IF NOT EXISTS message_recipients (
  message_ref TEXT NOT NULL REFERENCES messages(ref) ON DELETE CASCADE,
  email_norm TEXT NOT NULL,
  kind TEXT NOT NULL,
  PRIMARY KEY (message_ref, email_norm, kind)
);
CREATE INDEX IF NOT EXISTS idx_rcpt_email ON message_recipients(email_norm);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  ref UNINDEXED, subject, body, people, attachment_names,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_ref TEXT NOT NULL REFERENCES messages(ref) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider_ref TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_att_msg ON attachments(message_ref);

CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  name_norm TEXT NOT NULL DEFAULT '',
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contact_name ON contacts(name_norm);

CREATE TABLE IF NOT EXISTS contact_addresses (
  email_norm TEXT PRIMARY KEY,
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  email_raw TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_caddr_contact ON contact_addresses(contact_id);

CREATE TABLE IF NOT EXISTS identity_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_a TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  contact_b TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('probable','confirmed','rejected')),
  score REAL NOT NULL,
  evidence TEXT NOT NULL DEFAULT '[]',
  decided_by TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  UNIQUE (contact_a, contact_b)
);

CREATE TABLE IF NOT EXISTS memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  text TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('stated','inferred','user')),
  source_refs TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_subject ON memory(subject_type, subject_id);

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider_draft_id TEXT NOT NULL,
  to_json TEXT NOT NULL,
  cc_json TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  in_reply_to_ref TEXT,
  headers TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('draft','sent')),
  confirmation_code TEXT,
  code_expires_at TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  account_id TEXT,
  detail TEXT NOT NULL DEFAULT '{}'
);
`;

export type Row = Record<string, any>;

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Columns added after 0.1.0, for databases created by an older version. */
  private migrate() {
    const cols = new Set(this.all("PRAGMA table_info(drafts)").map((c) => c.name));
    if (!cols.has("updated_at")) this.db.exec("ALTER TABLE drafts ADD COLUMN updated_at TEXT");
  }

  all(sql: string, ...params: any[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  get(sql: string, ...params: any[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  run(sql: string, ...params: any[]) {
    return this.db.prepare(sql).run(...params);
  }

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  getSetting(key: string): string | undefined {
    return this.get("SELECT value FROM settings WHERE key = ?", key)?.value;
  }

  setSetting(key: string, value: string) {
    this.run("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  audit(actor: string, action: string, accountId: string | null, detail: object = {}) {
    this.run(
      "INSERT INTO audit_log(at, actor, action, account_id, detail) VALUES(?, ?, ?, ?, ?)",
      new Date().toISOString(), actor, action, accountId, JSON.stringify(detail),
    );
  }

  close() {
    this.db.close();
  }
}

export const j = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
};
