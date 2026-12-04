// turnlog.ts — the raw log layer: every Pi turn, verbatim, searchable.
//
// Bitter-lesson half (Kumar): nothing is compressed at write time. Each user
// and assistant message in ~/.pi/agent/sessions is a potential row, with
// a pointer back to its session file and entry id. Known boilerplate is
// left in the source transcript, not indexed.
//
// One substrate, many lenses: every row carries `lane` (operator | worker,
// from provenance.ts's drone-opening judgment) and `project` (the session
// cwd). Nothing is split into separate stores; a lens is a WHERE clause.
//
// Derived and rebuildable (rule 7): the database lives under
// $CIRCADIAN_HOME/turns/, outside mind/. Delete it and `circadian turn index`
// rebuilds it from the session files.
//
// Incremental: session files are append-only JSONL, so each file keeps a byte
// offset. A sync reads only the new bytes. A file that shrank is re-read.
//
// Schema v2 (2026-12-03): a turn's prose (`text`) and its tool calls
// (`tools`) are separate FTS columns, weighted separately; tool calls weigh 0
// by default so `[tool bash]` stubs never match. Each EXCHANGE (a user message
// plus the agent's final prose answer to it) carries one dense vector (`vecs`,
// keyed by the user turn's rowid, int8, Qwen3-Embedding). Assistant prose
// also gets its own vector so interim and standalone answers are searchable.
// Meaning matches
// where words do not (voice typos: "Quinn" for Qwen). A short message alone
// ("excellent. next steps") embeds close to everything; with its answer it is
// about something. Older databases are rebuilt: derived data.

import type { DatabaseSync } from "node:sqlite";
import { closeSync, mkdirSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDroneOpening } from "./provenance.ts";

export const CIRCADIAN_HOME = () => process.env.CIRCADIAN_HOME || join(homedir(), "circadian");
export const TURN_DB = () => process.env.CIRCADIAN_TURN_DB || join(CIRCADIAN_HOME(), "turns", "turns.db");
export const PI_SESSIONS = () => process.env.CIRCADIAN_PI_SESSIONS || join(homedir(), ".pi", "agent", "sessions");

/** Longest text kept per row. Longer messages keep head and tail. */
const MAX_ROW_CHARS = 24_000;

export type Lane = "operator" | "worker" | "unknown";

// Match whole prompts, not keywords: a greeting or model question can
// introduce a real task. Do not apply a blanket floor to short commands.
const MODEL_NAME = "(?:pi|claude|gemini|codex|chat ?gpt|chat gippity|gpt(?:-[\\d.]+)?|qwen)";
const NOISE_PATTERNS = {
  tab_title: /^generate a concise tab title for this coding chat\. rules: - 2 to 5 words\. - title case\. - describe the actual task, not the wording style\. - do not copy the user's prompt verbatim\. - do not inspect files or run commands\. - return only the title, with no quotes(?: or punctuation\. user prompt: .+|\.?)$/i,
  session_naming: /^hello from the new session[.!]?$/i,
  exact_reply: /^(?:(?:reply with|say) exactly(?::| one word:| the word) (?:[\w-]+|(?:sagt wait-report|agnt echo-ping) done)(?: and then stop\. do not run any commands\.)?|print the word cairn and stop)[.!]?$/i,
  greeting: new RegExp(`^(?:hi|hello|hey|yo)(?:[, ]+${MODEL_NAME})?(?:[,.!] let'?s start a new session)?[.!]?$`, "i"),
  model_identity: new RegExp(`^(?:what model are you|(?:is this|are you) ${MODEL_NAME}(?: [\\d.]+)?)\\??$`, "i"),
  // A three-character floor for non-lexical hesitation only; even a
  // one-character selection or a short command can carry real intent.
  short_filler: /^(?:uh|um|hm|hmm)$/i,
};
const PI_TEST_CWD = /(?:\/T|\/tmp)\/pi-\d+-\d+-[a-z0-9]+$/;
const PI_TEST_USER = new Set(["root", "target", "fork callback message"]);
const PI_TEST_ASSISTANT = new Set(["root reply", "target reply"]);
type NoiseRule = keyof typeof NOISE_PATTERNS | "pi_fixture" | "cairn_fixture";
type NoiseCounts = Partial<Record<NoiseRule, number>>;
/** Rule name, or null. Exclusions use whole messages and fixture provenance. */
export function isNoiseTurn(row: Pick<TurnRow, "role" | "text"> & Partial<Pick<TurnRow, "project" | "seq">>): NoiseRule | null {
  const text = row.text.trim().replace(/\s+/g, " ");
  if (row.project && PI_TEST_CWD.test(row.project) &&
    (row.role === "user" ? PI_TEST_USER : PI_TEST_ASSISTANT).has(text)) return "pi_fixture";
  if (row.role !== "user") {
    if (text === "CAIRN" && row.seq === 1 && row.project?.endsWith("/cairn")) return "cairn_fixture";
    return null;
  }
  for (const rule of Object.keys(NOISE_PATTERNS) as (keyof typeof NOISE_PATTERNS)[]) {
    if (NOISE_PATTERNS[rule].test(text)) return rule;
  }
  return null;
}

export interface SyncStats {
  noise_skipped: NoiseCounts;
  files_seen: number;
  files_changed: number;
  files_reset: number;
  rows_added: number;
  bytes_read: number;
  scan_ms: number;
  read_ms: number;
  write_ms: number;
  total_ms: number;
}

export interface TurnRow {
  rowid: number;
  session: string;
  entry: string;
  seq: number;
  ts: string;
  role: "user" | "assistant";
  lane: Lane;
  project: string;
  path: string;
  text: string;
  tools: string;
}

export const SCHEMA_VERSION = 4;
const REBUILD_BELOW_VERSION = 3;
// Retain only exchange boundaries, not the text of excluded messages.
const NOISE_BOUNDARIES = "TABLE IF NOT EXISTS excluded_users (session TEXT NOT NULL, seq INTEGER NOT NULL, path TEXT NOT NULL, PRIMARY KEY(session, seq)) WITHOUT ROWID";
const ROW_COLS = "t.rowid, t.session, t.entry, t.seq, t.ts, t.role, t.lane, t.project, t.path, t.text, t.tools";

const require = createRequire(import.meta.url);

export function openTurnDb(path = TURN_DB(), { readOnly = false } = {}): DatabaseSync {
  if (!readOnly) mkdirSync(join(path, ".."), { recursive: true });
  const db: DatabaseSync = process.versions.bun
    ? new (require("bun:sqlite").Database)(path, { readonly: readOnly, strict: true })
    : new (require("node:sqlite").DatabaseSync)(path, { readOnly });
  const version = Number((db.prepare("PRAGMA user_version").get() as any).user_version);
  if (readOnly) {
    // Pre-prune evals also use the exchange queries; do not change the DB.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'excluded_users'").get()) db.exec(`CREATE TEMP ${NOISE_BOUNDARIES}`);
    return db;
  }
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  if (version < REBUILD_BELOW_VERSION) {
    // Derived data: drop and rebuild from the session files.
    db.exec(`
      DROP TRIGGER IF EXISTS turns_ai; DROP TRIGGER IF EXISTS turns_ad;
      DROP TABLE IF EXISTS turns_fts; DROP TABLE IF EXISTS vecs; DROP TABLE IF EXISTS turns; DROP TABLE IF EXISTS files;
      DROP TABLE IF EXISTS excluded_users;
    `);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS files (
      path TEXT PRIMARY KEY, size INTEGER NOT NULL, offset INTEGER NOT NULL,
      session TEXT, project TEXT, lane TEXT NOT NULL DEFAULT 'unknown', seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS turns (
      rowid INTEGER PRIMARY KEY,
      session TEXT NOT NULL, entry TEXT NOT NULL, seq INTEGER NOT NULL,
      ts TEXT, role TEXT NOT NULL, lane TEXT NOT NULL, project TEXT, path TEXT NOT NULL,
      text TEXT NOT NULL, tools TEXT NOT NULL DEFAULT '',
      UNIQUE(session, entry)
    );
    CREATE INDEX IF NOT EXISTS turns_session_seq ON turns(session, seq);
    CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(text, tools, content='turns', content_rowid='rowid', tokenize='porter unicode61');
    CREATE TRIGGER IF NOT EXISTS turns_ai AFTER INSERT ON turns BEGIN
      INSERT INTO turns_fts(rowid, text, tools) VALUES (new.rowid, new.text, new.tools);
    END;
    CREATE TRIGGER IF NOT EXISTS turns_ad AFTER DELETE ON turns BEGIN
      INSERT INTO turns_fts(turns_fts, rowid, text, tools) VALUES ('delete', old.rowid, old.text, old.tools);
      DELETE FROM vecs WHERE rowid = old.rowid;
    END;
    CREATE TABLE IF NOT EXISTS vecs (rowid INTEGER PRIMARY KEY, model TEXT NOT NULL, dims INTEGER NOT NULL, v BLOB NOT NULL);
  `);
  db.exec(`CREATE ${NOISE_BOUNDARIES}`);
  // Existing v3 data is migrated by explicit prune, not by opening it.
  if (version < REBUILD_BELOW_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return db;
}

function recordExclusion(db: DatabaseSync) {
  return db.prepare("INSERT OR IGNORE INTO excluded_users(session,seq,path) VALUES(?,?,?)");
}

export function pruneNoiseTurns(db: DatabaseSync, { dryRun = false } = {}) {
  const by_rule: NoiseCounts = {};
  let matched = 0;
  db.exec(dryRun ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const exclude = dryRun ? null : recordExclusion(db);
    const remove = dryRun ? null : db.prepare("DELETE FROM turns WHERE rowid = ?");
    // Materialize first: mutating a table while iterating its cursor may skip rows.
    const rows = db.prepare("SELECT rowid, session, seq, path, project, role, text FROM turns WHERE text != ''").all() as unknown as Pick<TurnRow, "rowid" | "session" | "seq" | "path" | "project" | "role" | "text">[];
    for (const row of rows) {
      const rule = isNoiseTurn(row);
      if (!rule) continue;
      by_rule[rule] = (by_rule[rule] ?? 0) + 1;
      matched++;
      if (row.role === "user") exclude?.run(row.session, row.seq, row.path);
      remove?.run(row.rowid); // trigger removes FTS and vector entries
    }
    if (!dryRun && Number((db.prepare("PRAGMA user_version").get() as any).user_version) < SCHEMA_VERSION)
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (err) { db.exec("ROLLBACK"); throw err; }
  return { dry_run: dryRun, matched, removed: dryRun ? 0 : matched, by_rule };
}

function sessionFiles(root: string): string[] {
  const out: string[] = [];
  let dirs: string[] = [];
  try { dirs = readdirSync(root); } catch { return out; }
  for (const d of dirs) {
    const dir = join(root, d);
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const n of names) if (n.endsWith(".jsonl")) out.push(join(dir, n));
  }
  return out;
}

/** A Pi message split into its prose (text blocks only: no thinking, no tool
 * payloads) and the names of the tools it called. Tool output (toolResult
 * messages) is never indexed. */
export function messageParts(message: any): { text: string; tools: string } {
  const c = message?.content;
  if (typeof c === "string") return { text: c.trim(), tools: "" };
  if (!Array.isArray(c)) return { text: "", tools: "" };
  const parts: string[] = [];
  const tools: string[] = [];
  for (const b of c) {
    if (b?.type === "text" && typeof b.text === "string") parts.push(b.text);
    else if (b?.type === "toolCall" && b.name) tools.push(String(b.name));
  }
  return { text: parts.join("\n").trim(), tools: tools.join(" ") };
}

/** Prose only, for callers that want what was said. */
export function messageText(message: any): string {
  return messageParts(message).text;
}

function clip(text: string): string {
  if (text.length <= MAX_ROW_CHARS) return text;
  const half = Math.floor(MAX_ROW_CHARS / 2);
  return `${text.slice(0, half)}\n…[${text.length - MAX_ROW_CHARS} chars omitted]…\n${text.slice(-half)}`;
}

function readFrom(path: string, offset: number, size: number): Buffer {
  const len = size - offset;
  const buf = Buffer.alloc(len);
  const fd = openSync(path, "r");
  try { readSync(fd, buf, 0, len, offset); } finally { closeSync(fd); }
  return buf;
}

/**
 * Bring the index up to date with the session files.
 * `only` limits the scan to the given paths (the hot path: the current
 * session). Without it every file is stat'ed.
 */
export function syncTurns(db: DatabaseSync, opts: { root?: string; only?: string[] } = {}): SyncStats {
  const t0 = performance.now();
  const files = opts.only ?? sessionFiles(opts.root ?? PI_SESSIONS());
  const getFile = db.prepare("SELECT size, offset, session, project, lane, seq FROM files WHERE path = ?");
  const putFile = db.prepare(
    "INSERT INTO files(path,size,offset,session,project,lane,seq) VALUES(?,?,?,?,?,?,?) " +
      "ON CONFLICT(path) DO UPDATE SET size=excluded.size, offset=excluded.offset, session=excluded.session, project=excluded.project, lane=excluded.lane, seq=excluded.seq",
  );
  const putTurn = db.prepare(
    "INSERT OR IGNORE INTO turns(session,entry,seq,ts,role,lane,project,path,text,tools) VALUES(?,?,?,?,?,?,?,?,?,?)",
  );
  const exclude = recordExclusion(db);
  const dropPath = db.prepare("DELETE FROM turns WHERE path = ?");
  const dropExclusions = db.prepare("DELETE FROM excluded_users WHERE path = ?");
  const relane = db.prepare("UPDATE turns SET lane = ? WHERE session = ?");

  const stats: SyncStats = { noise_skipped: {}, files_seen: files.length, files_changed: 0, files_reset: 0, rows_added: 0, bytes_read: 0, scan_ms: 0, read_ms: 0, write_ms: 0, total_ms: 0 };
  const changed: { path: string; size: number; prior: any }[] = [];
  for (const path of files) {
    let size: number;
    try { size = statSync(path).size; } catch { continue; }
    const prior = getFile.get(path) as any;
    if (prior && prior.size === size && prior.offset === size) continue;
    changed.push({ path, size, prior });
  }
  stats.scan_ms = performance.now() - t0;
  stats.files_changed = changed.length;

  for (const { path, size, prior } of changed) {
    const tr = performance.now();
    let offset = prior?.offset ?? 0;
    let session: string | null = prior?.session ?? null;
    let project: string | null = prior?.project ?? null;
    let lane: Lane = (prior?.lane as Lane) ?? "unknown";
    let seq: number = prior?.seq ?? 0;
    let reset = false;
    if (prior && size < prior.offset) { offset = 0; session = null; project = null; lane = "unknown"; seq = 0; reset = true; stats.files_reset++; }
    const buf = readFrom(path, offset, size);
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) { stats.read_ms += performance.now() - tr; continue; } // no complete line yet
    const chunk = buf.subarray(0, lastNl + 1).toString("utf8");
    stats.bytes_read += lastNl + 1;
    const rows: any[][] = [];
    const excluded: [string, number][] = [];
    let laneDecided = lane !== "unknown";
    for (const line of chunk.split("\n")) {
      if (!line) continue;
      let r: any;
      try { r = JSON.parse(line); } catch { continue; }
      if (r.type === "session") { session = r.id; project = r.cwd ?? null; continue; }
      if (r.type !== "message") continue;
      const role = r.message?.role;
      if (role !== "user" && role !== "assistant") continue;
      const { text, tools } = messageParts(r.message);
      if (!text && !tools) continue;
      if (!laneDecided && role === "user" && text) { lane = isDroneOpening(text) ? "worker" : "operator"; laneDecided = true; }
      const rowSeq = seq++;
      const rule = isNoiseTurn({ role, text, project: project ?? undefined, seq: rowSeq });
      if (rule) {
        stats.noise_skipped[rule] = (stats.noise_skipped[rule] ?? 0) + 1;
        if (role === "user") excluded.push([session ?? path, rowSeq]);
        continue;
      }
      rows.push([session ?? path, r.id, rowSeq, r.timestamp ?? null, role, lane, project, path, clip(text), tools]);
    }
    stats.read_ms += performance.now() - tr;
    const tw = performance.now();
    db.exec("BEGIN");
    try {
      if (reset) { dropPath.run(path); dropExclusions.run(path); }
      for (const [id, rowSeq] of excluded) exclude.run(id, rowSeq, path);
      for (const row of rows) {
        const res = putTurn.run(...row);
        stats.rows_added += Number(res.changes);
      }
      // Rows written before the lane was known get the decided lane.
      if (laneDecided && session) relane.run(lane, session);
      putFile.run(path, size, offset + lastNl + 1, session, project, lane, seq);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    stats.write_ms += performance.now() - tw;
  }
  stats.total_ms = performance.now() - t0;
  return stats;
}

export interface CorpusSize { turns: number; prose_turns: number; exchanges: number; vectors: number; sessions: number; db_bytes: number }

export function corpusSize(db: DatabaseSync, path = TURN_DB()): CorpusSize {
  const r = db.prepare("SELECT COUNT(*) AS n, SUM(text != '') AS p, SUM(role = 'user' AND text != '') AS x, COUNT(DISTINCT session) AS s FROM turns").get() as any;
  const v = db.prepare("SELECT COUNT(*) AS n FROM vecs").get() as any;
  let bytes = 0;
  for (const p of [path, `${path}-wal`]) { try { bytes += statSync(p).size; } catch {} }
  return { turns: Number(r.n), prose_turns: Number(r.p ?? 0), exchanges: Number(r.x ?? 0), vectors: Number(v.n), sessions: Number(r.s), db_bytes: bytes };
}

/** FTS5 query from free text: quoted terms OR'd, scoped to the prose column,
 * so user punctuation can never become FTS syntax and tool names never match. */
export function ftsQuery(terms: string[]): string {
  return `text : (${terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ")})`;
}

export interface SearchOptions {
  k: number;
  excludeSession?: string;
  lanes?: Lane[];
  project?: string;
}

function scopeWhere(o: SearchOptions, where: string[], args: any[]): void {
  if (o.excludeSession) { where.push("t.session != ?"); args.push(o.excludeSession); }
  if (o.lanes?.length) { where.push(`t.lane IN (${o.lanes.map(() => "?").join(",")})`); args.push(...o.lanes); }
  if (o.project) { where.push("t.project = ?"); args.push(o.project); }
}

/** Keyword half. Rows with no prose (tool-call-only turns) never match. */
export function searchTurns(db: DatabaseSync, terms: string[], o: SearchOptions): (TurnRow & { bm25: number })[] {
  if (terms.length === 0) return [];
  const where: string[] = ["turns_fts MATCH ?", "t.text != ''", "length(t.text) >= ?"];
  const args: any[] = [ftsQuery(terms), MIN_PROSE_CHARS];
  scopeWhere(o, where, args);
  args.push(o.k);
  const sql =
    `SELECT ${ROW_COLS}, bm25(turns_fts, 1.0, 0.0) AS bm25 ` +
    `FROM turns_fts JOIN turns t ON t.rowid = turns_fts.rowid WHERE ${where.join(" AND ")} ORDER BY bm25 LIMIT ?`;
  return db.prepare(sql).all(...args) as any;
}

export function getTurns(db: DatabaseSync, rowids: number[]): TurnRow[] {
  if (!rowids.length) return [];
  return db.prepare(`SELECT ${ROW_COLS} FROM turns t WHERE t.rowid IN (${rowids.map(() => "?").join(",")})`).all(...rowids) as any;
}

/** The user message an agent turn was answering. */
export function questionFor(db: DatabaseSync, session: string, seq: number): TurnRow | undefined {
  return db.prepare(`SELECT ${ROW_COLS} FROM turns t, (SELECT ? AS session, ? AS seq) a
    WHERE t.session = a.session AND t.seq < a.seq AND t.role = 'user' AND t.text != ''
    AND t.seq > COALESCE((SELECT MAX(x.seq) FROM excluded_users x WHERE x.session = a.session AND x.seq < a.seq), -1)
    ORDER BY t.seq DESC LIMIT 1`).get(session, seq) as TurnRow | undefined ?? undefined;
}

const NEXT_USER = `MIN(
  COALESCE((SELECT MIN(u.seq) FROM turns u WHERE u.session = t.session AND u.seq > t.seq AND u.role = 'user' AND u.text != ''), 1e18),
  COALESCE((SELECT MIN(x.seq) FROM excluded_users x WHERE x.session = t.session AND x.seq > t.seq), 1e18))`;

/** The agent's final prose answer to a user message: the last assistant prose
 * before the next user message. */
export function answerFor(db: DatabaseSync, session: string, userSeq: number): TurnRow | undefined {
  return db.prepare(
    `SELECT ${ROW_COLS.replace(/t\./g, "a.")} FROM turns a, (SELECT ? AS session, ? AS seq) t ` +
      `WHERE a.session = t.session AND a.seq > t.seq AND a.seq < ${NEXT_USER} AND a.role = 'assistant' AND a.text != '' ORDER BY a.seq DESC LIMIT 1`,
  ).get(session, userSeq) as TurnRow | undefined ?? undefined;
}

// ---------------------------------------------------------------- vectors
// Dense half. Qwen3-Embedding-4B on the local server (:10240), truncated to
// EMBED_DIMS (Matryoshka) and stored as int8. One process keeps every vector
// in one Int8Array (~1 KB per turn) and scans it in full: at 66K turns that
// is ~65 MB and tens of milliseconds, measured per turn in the telemetry.

/** Shortest prose worth indexing ("ok", "go" carry no recall). */
export const MIN_PROSE_CHARS = 24;
export const EMBED_DIMS = Number(process.env.CIRCADIAN_TURN_EMBED_DIMS || 1024);
export const EMBED_MODEL = process.env.CIRCADIAN_TURN_EMBED_MODEL || "mlx-community/Qwen3-Embedding-4B-4bit-DWQ";
const EMBED_BASE = process.env.CIRCADIAN_TURN_EMBED_BASE_URL || "http://127.0.0.1:10240/v1";
const EMBED_DOC_CHARS = 2000;
const QUERY_INSTRUCT = "Instruct: Given the user's new message in a coding-agent conversation, retrieve past conversation turns that bear on it\nQuery: ";

const EMBED_ANSWER_CHARS = 1800;
export function embedDocText(r: { text: string; answer: string | null; role?: TurnRow["role"] }): string {
  if (r.role === "assistant") return `Agent: ${r.text.slice(0, EMBED_DOC_CHARS)}`;
  const q = r.text.length > EMBED_DOC_CHARS ? r.text.slice(0, EMBED_DOC_CHARS) : r.text;
  const a = r.answer ? (r.answer.length > EMBED_ANSWER_CHARS ? r.answer.slice(0, EMBED_ANSWER_CHARS) : r.answer) : "";
  return a ? `User: ${q}\n\nAgent: ${a}` : `User: ${q}`;
}

export function embedQueryText(q: string): string {
  return QUERY_INSTRUCT + q.slice(0, 4000);
}

/** Embed texts; each vector truncated to EMBED_DIMS and L2-normalised. */
export async function embedTexts(texts: string[], timeoutMs = 30_000): Promise<Float32Array[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${EMBED_BASE}/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: EMBED_MODEL, input: texts }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`embeddings HTTP ${res.status} at ${EMBED_BASE}`);
    const json = (await res.json()) as { data?: { index?: number; embedding?: number[] }[] };
    clearTimeout(timer);
    const data = [...(json.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (data.length !== texts.length) throw new Error(`embeddings: ${data.length} vectors for ${texts.length} inputs`);
    return data.map((d) => {
      const full = d.embedding ?? [];
      const n = Math.min(EMBED_DIMS, full.length);
      const v = new Float32Array(n);
      let ss = 0;
      for (let i = 0; i < n; i++) { v[i] = full[i]; ss += full[i] * full[i]; }
      const inv = ss > 0 ? 1 / Math.sqrt(ss) : 0;
      for (let i = 0; i < n; i++) v[i] *= inv;
      return v;
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw new Error(`embedding timed out after ${timeoutMs}ms`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Unit vector -> int8. Components of a unit vector are small, so scale by
 * the vector's own max so the 8 bits are spent on its range. */
export function quantize(v: Float32Array): Int8Array {
  let max = 0;
  for (let i = 0; i < v.length; i++) max = Math.max(max, Math.abs(v[i]));
  const s = max > 0 ? 127 / max : 0;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.round(v[i] * s);
  return q;
}

/** An exchange is closed once a later user message exists or it is 30 min
 * old; an open one could still be getting its answer. */
const CLOSED_AFTER_MS = 30 * 60_000;

/** Missing prose vectors, newest first. User rows wait for a closed exchange;
 * assistant messages are complete when persisted and embed independently. */
export function pendingVectors(db: DatabaseSync, limit: number) {
  const cutoff = new Date(Date.now() - CLOSED_AFTER_MS).toISOString();
  return db.prepare(
    "SELECT t.rowid, t.session, t.entry, t.role, t.text, " +
      `CASE WHEN t.role = 'user' THEN (SELECT a.text FROM turns a WHERE a.session = t.session AND a.seq > t.seq AND a.seq < ${NEXT_USER} AND a.role = 'assistant' AND a.text != '' ORDER BY a.seq DESC LIMIT 1) END AS answer ` +
      "FROM turns t LEFT JOIN vecs v ON v.rowid = t.rowid " +
      `WHERE v.rowid IS NULL AND t.text != '' AND (t.role = 'assistant' OR t.ts < ? OR ${NEXT_USER} < 1e18) ` +
      "ORDER BY t.ts DESC, t.rowid DESC LIMIT ?",
  ).all(cutoff, limit) as unknown as (Pick<TurnRow, "rowid" | "session" | "entry" | "role" | "text"> & { answer: string | null })[];
}

export interface EmbedStats { rows: number; batches: number; embed_ms: number; write_ms: number; error?: string }

/** Embed up to `limit` pending turns, in batches. Stops at the first error and
 * reports it; whatever landed before it stays. */
export async function embedPending(db: DatabaseSync, limit: number, batch = 16, shouldStop: () => boolean = () => false): Promise<EmbedStats> {
  const st: EmbedStats = { rows: 0, batches: 0, embed_ms: 0, write_ms: 0 };
  // A concurrent sync/prune can remove a row while its embedding is in flight.
  const put = db.prepare(`INSERT OR IGNORE INTO vecs(rowid, model, dims, v)
    SELECT rowid, ?, ?, ? FROM turns WHERE rowid = ? AND session = ? AND entry = ?`);
  for (let tried = 0; tried < limit && !shouldStop();) {
    const rows = pendingVectors(db, Math.min(batch, limit - tried));
    if (!rows.length || shouldStop()) break;
    tried += rows.length;
    const te = performance.now();
    let vecs: Float32Array[];
    try { vecs = await embedTexts(rows.map(embedDocText), 120_000); } catch (err) { st.error = (err as Error).message; break; }
    st.embed_ms += performance.now() - te;
    const tw = performance.now();
    db.exec("BEGIN");
    try {
      let inserted = 0;
      rows.forEach((r, i) => {
        const q = quantize(vecs[i]);
        inserted += Number(put.run(EMBED_MODEL, q.length, new Uint8Array(q.buffer), r.rowid, r.session, r.entry).changes);
      });
      db.exec("COMMIT");
      st.rows += inserted;
    } catch (err) { db.exec("ROLLBACK"); st.error = (err as Error).message; break; }
    st.write_ms += performance.now() - tw;
    st.batches++;
  }
  return st;
}

/** In-memory vector matrix, loaded once per process and topped up with new rows. */
export class VectorCache {
  dims = EMBED_DIMS;
  n = 0;
  ids = new Int32Array(0);
  data = new Int8Array(0);
  inv = new Float32Array(0); // 1/||row||, so a search is one dot product per row
  private maxRowid = 0;

  /** Load rows not yet in memory. Returns how many were added. */
  refresh(db: DatabaseSync): number {
    const rows = db.prepare("SELECT rowid, v FROM vecs WHERE rowid > ? AND dims = ? ORDER BY rowid").all(this.maxRowid, this.dims) as any[];
    // A backfill can add rows below maxRowid; prune can delete cached rows.
    const missing = this.n ? (db.prepare("SELECT COUNT(*) AS c FROM vecs WHERE dims = ?").get(this.dims) as any).c - this.n - rows.length : 0;
    if (missing !== 0) return this.reload(db);
    if (!rows.length) return 0;
    this.append(rows);
    return rows.length;
  }

  reload(db: DatabaseSync): number {
    this.n = 0; this.maxRowid = 0; this.ids = new Int32Array(0); this.data = new Int8Array(0); this.inv = new Float32Array(0);
    const rows = db.prepare("SELECT rowid, v FROM vecs WHERE dims = ? ORDER BY rowid").all(this.dims) as any[];
    this.append(rows);
    return rows.length;
  }

  private append(rows: any[]): void {
    const n = this.n + rows.length;
    const ids = new Int32Array(n); ids.set(this.ids.subarray(0, this.n));
    const data = new Int8Array(n * this.dims); data.set(this.data.subarray(0, this.n * this.dims));
    const inv = new Float32Array(n); inv.set(this.inv.subarray(0, this.n));
    rows.forEach((r, i) => {
      const b: Uint8Array = r.v;
      const row = new Int8Array(b.buffer, b.byteOffset, this.dims);
      ids[this.n + i] = Number(r.rowid);
      data.set(row, (this.n + i) * this.dims);
      let ss = 0;
      for (let j = 0; j < this.dims; j++) ss += row[j] * row[j];
      inv[this.n + i] = ss > 0 ? 1 / Math.sqrt(ss) : 0;
      if (Number(r.rowid) > this.maxRowid) this.maxRowid = Number(r.rowid);
    });
    this.ids = ids; this.data = data; this.inv = inv; this.n = n;
  }

  /** Top-k rowids by cosine with a unit query (int8 rows rescaled by norm). */
  search(q: Float32Array, k: number, allow?: (rowid: number) => boolean): { rowid: number; cos: number }[] {
    const d = this.dims;
    const top: { rowid: number; cos: number }[] = [];
    let floor = -Infinity;
    for (let r = 0; r < this.n; r++) {
      const off = r * d;
      let dot = 0;
      for (let i = 0; i < d; i++) dot += this.data[off + i] * q[i];
      const cos = dot * this.inv[r];
      if (cos <= floor && top.length >= k) continue;
      const id = this.ids[r];
      if (allow && !allow(id)) continue;
      top.push({ rowid: id, cos });
      if (top.length > k) { top.sort((a, b) => b.cos - a.cos); top.length = k; floor = top[k - 1].cos; }
    }
    return top.sort((a, b) => b.cos - a.cos).slice(0, k);
  }
}
