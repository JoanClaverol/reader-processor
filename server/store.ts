import Database from "better-sqlite3";
import { chmodSync, mkdirSync, readdirSync } from "fs";
import path from "path";
import { DATA_DIR } from "./config";

const DB_PATH = path.join(DATA_DIR, "reader-processor.db");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    sender TEXT, subject TEXT, date_iso TEXT, html TEXT,
    fetched_at TEXT
);
CREATE TABLE IF NOT EXISTS articles (
    url TEXT PRIMARY KEY,
    final_url TEXT, title TEXT, html TEXT,
    fetched_at TEXT
);
CREATE TABLE IF NOT EXISTS sent (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    url TEXT,
    title TEXT,
    status TEXT NOT NULL,
    detail TEXT,
    filename TEXT,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bounces (
    msg_id TEXT PRIMARY KEY,
    processed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS note_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    external_id TEXT NOT NULL UNIQUE,
    message_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    url TEXT,
    title TEXT NOT NULL,
    source TEXT NOT NULL,
    via TEXT,
    channel TEXT NOT NULL,
    collection TEXT,
    text TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_try_at TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS noted (
    external_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
);
`;

export interface CachedMessage {
  id: string;
  sender: string;
  subject: string;
  date_iso: string;
  html: string;
}

let db: Database.Database | null = null;

function conn(): Database.Database {
  if (!db) {
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    db = new Database(DB_PATH);
    db.exec(SCHEMA);
    try {
      db.exec("ALTER TABLE articles ADD COLUMN word_count INTEGER");
    } catch {
      /* column already exists */
    }
    try {
      db.exec("ALTER TABLE articles ADD COLUMN authed INTEGER");
    } catch {
      /* column already exists */
    }
    try {
      db.exec("ALTER TABLE sent ADD COLUMN filename TEXT");
    } catch {
      /* column already exists */
    }
    restrictPermissions();
    pruneCaches(db);
    // The server runs for weeks between restarts; prune daily, not just at start.
    const opened = db;
    setInterval(() => pruneCaches(opened), 86_400_000).unref();
  }
  return db;
}

/**
 * The db holds email bodies and data/ holds the OAuth client and token, but
 * mkdirSync's mode only applies when it creates the directory — a data/ left
 * by an older checkout stayed world-readable. Tighten on every start.
 */
function restrictPermissions(): void {
  const tighten = (p: string, mode: number) => {
    try {
      chmodSync(p, mode);
    } catch {
      /* missing file, or not ours to change */
    }
  };
  tighten(DATA_DIR, 0o700);
  for (const name of readdirSync(DATA_DIR)) tighten(path.join(DATA_DIR, name), 0o600);
}

// Both caches only ever serve the last `days_back` of mail; anything older
// is dead weight (the db had grown past 40 MB). The send log is kept.
const CACHE_TTL_DAYS = 7;

function pruneCaches(conn: Database.Database): void {
  const cutoff = new Date(Date.now() - CACHE_TTL_DAYS * 86_400_000).toISOString().slice(0, 19);
  // The sender gives up on a note after a week and says so in the log; this
  // is for the notes nobody is sending any more, because the [llibreta] block
  // was taken out of the config. Their text must not outstay the caches.
  const stranded = new Date(Date.now() - (CACHE_TTL_DAYS + 1) * 86_400_000)
    .toISOString().slice(0, 19);
  const gone =
    conn.prepare("DELETE FROM messages WHERE fetched_at < ?").run(cutoff).changes +
    conn.prepare("DELETE FROM articles WHERE fetched_at < ?").run(cutoff).changes +
    conn.prepare("DELETE FROM note_outbox WHERE created_at < ?").run(stranded).changes;
  if (gone > 0) conn.exec("VACUUM");
}

const now = () => new Date().toISOString().slice(0, 19);

export function getCachedMessages(ids: string[]): Map<string, CachedMessage> {
  const map = new Map<string, CachedMessage>();
  if (ids.length === 0) return map;
  const marks = ids.map(() => "?").join(",");
  const rows = conn()
    .prepare(`SELECT * FROM messages WHERE id IN (${marks})`)
    .all(...ids) as CachedMessage[];
  for (const r of rows) map.set(r.id, r);
  return map;
}

export function cacheMessage(msg: CachedMessage): void {
  conn()
    .prepare(
      "INSERT OR REPLACE INTO messages (id, sender, subject, date_iso, html, fetched_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(msg.id, msg.sender, msg.subject, msg.date_iso, msg.html, now());
}

export interface CachedArticle {
  final_url: string;
  title: string;
  html: string;
  /** Holds what a subscriber sees: fetched signed in, or pasted by the user. */
  authed: boolean;
}

export function getArticle(url: string): CachedArticle | null {
  const row = conn().prepare("SELECT * FROM articles WHERE url = ?").get(url) as
    | { final_url: string; title: string; html: string; authed: number | null }
    | undefined;
  return row ? { ...row, authed: !!row.authed } : null;
}

export function putArticle(
  url: string, finalUrl: string, title: string, html: string, wordCount: number,
  authed = false,
): void {
  conn()
    .prepare(
      "INSERT OR REPLACE INTO articles (url, final_url, title, html, fetched_at, word_count, authed) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(url, finalUrl, title, html, now(), wordCount, authed ? 1 : 0);
}

/** word_count for every cached article, keyed by request URL. */
export function articleWordCounts(): Map<string, number> {
  const map = new Map<string, number>();
  const rows = conn()
    .prepare("SELECT url, word_count FROM articles WHERE word_count IS NOT NULL")
    .all() as { url: string; word_count: number }[];
  for (const r of rows) map.set(r.url, r.word_count);
  return map;
}

export function recordSent(
  messageId: string, kind: string, url: string | null, title: string,
  status: string, detail = "", filename: string | null = null,
): void {
  conn()
    .prepare(
      "INSERT INTO sent (message_id, kind, url, title, status, detail, filename, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(messageId, kind, url, title, status, detail, filename, now());
}

/**
 * Log a podcast export once: the dialog prepares the digest again whenever a
 * switch in it changes, and each of those runs would otherwise add its rows.
 */
export function recordPodcast(
  messageId: string, kind: string, url: string | null, title: string, detail: string,
): void {
  const since = new Date(Date.now() - 3_600_000).toISOString().slice(0, 19);
  const seen = conn()
    .prepare(
      "SELECT 1 FROM sent WHERE status='podcast' AND message_id=? AND kind=? AND url IS ? AND created_at >= ?",
    )
    .get(messageId, kind, url, since);
  if (!seen) recordSent(messageId, kind, url, title, "podcast", detail);
}

export interface SentRow {
  id: number;
  title: string | null;
  detail: string | null;
  status: string;
  filename: string | null;
  created_at: string;
}

/** Every log row that went out as an attachment, oldest first. */
export function sentRowsWithFilename(): SentRow[] {
  return conn()
    .prepare(
      "SELECT id, title, detail, status, filename, created_at FROM sent WHERE filename IS NOT NULL ORDER BY id ASC",
    )
    .all() as SentRow[];
}

export function updateSentStatus(id: number, status: string, detail: string): void {
  conn().prepare("UPDATE sent SET status = ?, detail = ? WHERE id = ?").run(status, detail, id);
}

export function isBounceProcessed(msgId: string): boolean {
  return !!conn().prepare("SELECT 1 FROM bounces WHERE msg_id = ?").get(msgId);
}

export function markBounceProcessed(msgId: string): void {
  conn()
    .prepare("INSERT OR IGNORE INTO bounces (msg_id, processed_at) VALUES (?, ?)")
    .run(msgId, now());
}

export function sentKeys(): Set<string> {
  const keys = new Set<string>();
  const rows = conn()
    .prepare("SELECT message_id, kind, url FROM sent WHERE status='sent'")
    .all() as { message_id: string; kind: string; url: string | null }[];
  for (const r of rows) {
    keys.add(r.kind === "body" ? `body:${r.message_id}` : `link:${r.url}`);
  }
  return keys;
}

export function recentLog(limit = 100): unknown[] {
  return conn().prepare("SELECT * FROM sent ORDER BY id DESC LIMIT ?").all(limit);
}

// ---------- notes on their way to the Llibreta ----------
// An article waits here, text and all, only until the Llibreta has taken it;
// then the row goes and the log keeps one line. The text has to be held
// because the article cache it came from is pruned, and the Llibreta's server
// may be away for longer than a request can wait.

export interface NotePiece {
  /** What makes two saves the same article: its URL, or gmail:<id> for a whole newsletter. */
  externalId: string;
  messageId: string;
  kind: string;
  url: string | null;
  title: string;
  source: string;
  via: string | null;
  channel: string;
  collection: string | null;
  text: string;
}

export interface OutboxRow extends NotePiece {
  id: number;
  attempts: number;
  lastError: string | null;
  createdAt: string;
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19);

/** False when this article is already waiting or was already saved. */
export function enqueueNote(piece: NotePiece, nowMs = Date.now()): boolean {
  if (conn().prepare("SELECT 1 FROM noted WHERE external_id = ?").get(piece.externalId)) {
    return false;
  }
  const info = conn()
    .prepare(
      `INSERT OR IGNORE INTO note_outbox
         (external_id, message_id, kind, url, title, source, via, channel, collection, text,
          next_try_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      piece.externalId, piece.messageId, piece.kind, piece.url, piece.title, piece.source,
      piece.via, piece.channel, piece.collection, piece.text, iso(nowMs), iso(nowMs),
    );
  return info.changes > 0;
}

/** The next note whose turn has come, oldest first. */
export function nextDueNote(nowMs = Date.now()): OutboxRow | null {
  const r = conn()
    .prepare("SELECT * FROM note_outbox WHERE next_try_at <= ? ORDER BY next_try_at, id LIMIT 1")
    .get(iso(nowMs)) as Record<string, any> | undefined;
  if (!r) return null;
  return {
    id: r.id, externalId: r.external_id, messageId: r.message_id, kind: r.kind, url: r.url,
    title: r.title, source: r.source, via: r.via, channel: r.channel, collection: r.collection,
    text: r.text, attempts: r.attempts, lastError: r.last_error, createdAt: r.created_at,
  };
}

export function noteRetryLater(id: number, error: string, nextTryMs: number): void {
  conn()
    .prepare("UPDATE note_outbox SET attempts = attempts + 1, last_error = ?, next_try_at = ? WHERE id = ?")
    .run(error.slice(0, 500), iso(nextTryMs), id);
}

/**
 * The note left the outbox: taken by the Llibreta ('note') or given up on
 * ('error'). A taken one is remembered by its external id alone, which is
 * what keeps a later podcast from sending the same article again; one given
 * up on is not, so ticking it again tries again.
 */
export function noteSettled(row: OutboxRow, status: "note" | "error", detail: string): void {
  const db = conn();
  db.transaction(() => {
    db.prepare("DELETE FROM note_outbox WHERE id = ?").run(row.id);
    if (status === "note") {
      db.prepare("INSERT OR IGNORE INTO noted (external_id, created_at) VALUES (?, ?)")
        .run(row.externalId, now());
    }
    recordSent(row.messageId, row.kind, row.url, row.title, status, detail);
  })();
}

export function outboxSummary(): { waiting: number; lastError: string | null } {
  const db = conn();
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM note_outbox").get() as { n: number };
  const failing = db
    .prepare("SELECT last_error FROM note_outbox WHERE last_error IS NOT NULL ORDER BY id DESC LIMIT 1")
    .get() as { last_error: string } | undefined;
  return { waiting: n, lastError: failing?.last_error ?? null };
}
