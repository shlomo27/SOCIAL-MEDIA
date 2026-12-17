import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
export const db = new Database(config.dbPath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  id_number TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS login_tokens (
  token TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions_web (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  story TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'starting',
  summary TEXT NOT NULL DEFAULT '',
  session_id TEXT,
  approve_each INTEGER NOT NULL DEFAULT 0,
  question TEXT,
  complaint TEXT,
  followup_at INTEGER,
  followup_reason TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  cursor_ts TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL REFERENCES cases(id),
  kind TEXT NOT NULL,           -- out_email | in_email | agent | user | system
  addr TEXT,
  subject TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL REFERENCES cases(id),
  tool_use_id TEXT NOT NULL UNIQUE,
  tool_name TEXT NOT NULL,
  input TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'awaiting',  -- awaiting | approved | rejected | done
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL REFERENCES cases(id),
  text TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_seen (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL
);
`);

// Columns added after the first release (SQLite has no "ADD COLUMN IF NOT EXISTS").
function addColumn(table: string, column: string, type: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
addColumn("users", "wa_id", "TEXT");            // WhatsApp number, e.g. 972541234567
addColumn("users", "wa_state", "TEXT");         // where the WhatsApp sign-up conversation stands
addColumn("users", "wa_last_in", "INTEGER");    // last message from the customer (opens Meta's 24-hour window)
addColumn("users", "wa_template_at", "INTEGER");
addColumn("users", "wa_draft", "TEXT");         // a story sent before sign-up finished
addColumn("users", "cc_email", "TEXT");         // optional address that gets a copy of every email
addColumn("users", "consent_at", "INTEGER");
addColumn("cases", "wa_update", "TEXT");        // the agent's latest update, sent when its turn ends
addColumn("cases", "wa_notified", "INTEGER NOT NULL DEFAULT 0");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_wa_id ON users(wa_id) WHERE wa_id IS NOT NULL");

export type User = {
  id: number; email: string; name: string; phone: string; id_number: string; created_at: number;
  wa_id: string | null; wa_state: string | null; wa_last_in: number | null; wa_template_at: number | null;
  wa_draft: string | null; cc_email: string | null; consent_at: number | null;
};

/** WhatsApp customers get a placeholder login email on the reserved .invalid domain, which never receives mail. */
export const isPlaceholderEmail = (email: string) => email.endsWith(".invalid");
/** Where the customer's copy of each email goes, if anywhere. */
export function copyAddress(u: User): string | null {
  if (u.cc_email) return u.cc_email;
  return isPlaceholderEmail(u.email) ? null : u.email;
}
export type Case = {
  id: string; user_id: number; story: string; title: string; company: string; status: string; summary: string;
  session_id: string | null; approve_each: number; question: string | null; complaint: string | null;
  followup_at: number | null; followup_reason: string | null; active: number; cursor_ts: string | null;
  created_at: number; updated_at: number; wa_update: string | null; wa_notified: number;
};
export type Message = { id: number; case_id: string; kind: string; addr: string | null; subject: string | null; body: string; created_at: number };
export type PendingAction = { id: number; case_id: string; tool_use_id: string; tool_name: string; input: string; state: string; created_at: number };

export const q = {
  userByEmail: db.prepare<[string], User>("SELECT * FROM users WHERE email = ?"),
  userById: db.prepare<[number], User>("SELECT * FROM users WHERE id = ?"),
  insertUser: db.prepare("INSERT INTO users (email, created_at) VALUES (?, ?)"),
  updateProfile: db.prepare("UPDATE users SET name = ?, phone = ?, id_number = ? WHERE id = ?"),

  userByWa: db.prepare<[string], User>("SELECT * FROM users WHERE wa_id = ?"),
  openCasesByUser: db.prepare<[number], Case>("SELECT * FROM cases WHERE user_id = ? AND status NOT IN ('resolved','partially_resolved','not_resolved') ORDER BY updated_at DESC"),

  caseById: db.prepare<[string], Case>("SELECT * FROM cases WHERE id = ?"),
  casesByUser: db.prepare<[number], Case>("SELECT * FROM cases WHERE user_id = ? ORDER BY updated_at DESC"),
  activeCases: db.prepare<[], Case>("SELECT * FROM cases WHERE active = 1 AND session_id IS NOT NULL"),
  dueFollowups: db.prepare<[number], Case>("SELECT * FROM cases WHERE followup_at IS NOT NULL AND followup_at <= ? AND session_id IS NOT NULL"),

  messagesByCase: db.prepare<[string], Message>("SELECT * FROM messages WHERE case_id = ? ORDER BY created_at, id"),
  addMessage: db.prepare("INSERT INTO messages (case_id, kind, addr, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?)"),
  sentEmailsSince: db.prepare<[string, number], { n: number }>("SELECT COUNT(*) AS n FROM messages WHERE case_id = ? AND kind = 'out_email' AND created_at >= ?"),

  pendingByCase: db.prepare<[string], PendingAction>("SELECT * FROM pending_actions WHERE case_id = ? AND state IN ('awaiting','approved','rejected') ORDER BY id"),
  pendingByToolUse: db.prepare<[string], PendingAction>("SELECT * FROM pending_actions WHERE tool_use_id = ?"),
  pendingById: db.prepare<[number], PendingAction>("SELECT * FROM pending_actions WHERE id = ?"),
  addPending: db.prepare("INSERT OR IGNORE INTO pending_actions (case_id, tool_use_id, tool_name, input, created_at) VALUES (?, ?, ?, ?, ?)"),
  setPendingState: db.prepare("UPDATE pending_actions SET state = ?, input = ? WHERE id = ?"),

  queueForAgent: db.prepare("INSERT INTO agent_inbox (case_id, text, created_at) VALUES (?, ?, ?)"),
  unsentForCase: db.prepare<[string], { id: number; text: string }>("SELECT id, text FROM agent_inbox WHERE case_id = ? AND sent = 0 ORDER BY id"),
  casesWithUnsent: db.prepare<[], { case_id: string }>("SELECT DISTINCT case_id FROM agent_inbox WHERE sent = 0"),
  markSent: db.prepare("UPDATE agent_inbox SET sent = 1 WHERE id = ?"),

  isProcessed: db.prepare<[string], { event_id: string }>("SELECT event_id FROM processed_events WHERE event_id = ?"),
  markProcessed: db.prepare("INSERT OR IGNORE INTO processed_events (event_id, case_id) VALUES (?, ?)"),
};

export function updateCase(id: string, fields: Partial<Omit<Case, "id">>) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const sets = keys.map((k) => `${k} = @${k}`).join(", ");
  db.prepare(`UPDATE cases SET ${sets}, updated_at = @__now WHERE id = @__id`).run({ ...fields, __now: Date.now(), __id: id });
}

export function addMessage(caseId: string, kind: string, body: string, addr: string | null = null, subject: string | null = null) {
  q.addMessage.run(caseId, kind, addr, subject, body, Date.now());
  updateCase(caseId, {});
}

export function getSetting(key: string): string | undefined {
  return (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}
export function setSetting(key: string, value: string) {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function updateUser(id: number, fields: Partial<Omit<User, "id">>) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const sets = keys.map((k) => `${k} = @${k}`).join(", ");
  db.prepare(`UPDATE users SET ${sets} WHERE id = @__id`).run({ ...fields, __id: id });
}
