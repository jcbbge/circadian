// turnlog.test.ts — the raw turn log: prose/tool split, exchange pairing,
// keyword scoping and the int8 vector scan. Real SQLite in a temp dir, real
// session-file fixtures; no mocks of the code under test.
// Run: node --test src/turnlog.test.ts   (bun is not on hive or M5)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  VectorCache, answerFor, embedDocText, ftsQuery, messageParts, openTurnDb, pendingVectors,
  quantize, questionFor, searchTurns, syncTurns,
} from "./turnlog.ts";

const old = "2026-11-01T10:00:00.000Z";
const msg = (id: string, role: string, content: any, ts = old) => JSON.stringify({ type: "message", id, timestamp: ts, message: { role, content } });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "turnlog-test-"));
  const sessions = join(dir, "sessions", "--proj--");
  mkdirSync(sessions, { recursive: true });
  const lines = [
    JSON.stringify({ type: "session", id: "s1", cwd: "/Users/x/proj" }),
    msg("u1", "user", "why does the qwen picker return zero items for the collapse step"),
    msg("a1", "assistant", [{ type: "text", text: "Let me look." }, { type: "toolCall", name: "bash" }]),
    msg("a2", "assistant", [{ type: "toolCall", name: "bash" }]),
    msg("a3", "assistant", [{ type: "text", text: "The search hands it junk passages; it is right to refuse them." }]),
    msg("u2", "user", "ok fix the search then"),
    msg("a4", "assistant", [{ type: "text", text: "Done: tool stubs are dropped from the index." }]),
    msg("u3", "user", "and what about bash scripts generally", new Date().toISOString()),
  ];
  writeFileSync(join(sessions, "s1.jsonl"), lines.join("\n") + "\n");
  const db = openTurnDb(join(dir, "turns.db"));
  syncTurns(db, { root: join(dir, "sessions") });
  return { dir, db };
}

test("messageParts splits prose from tool calls", () => {
  assert.deepEqual(messageParts({ content: [{ type: "text", text: " hi " }, { type: "toolCall", name: "bash" }, { type: "thinking", thinking: "x" }] }), { text: "hi", tools: "bash" });
  assert.deepEqual(messageParts({ content: "plain" }), { text: "plain", tools: "" });
});

test("ftsQuery quotes terms and scopes to the prose column", () => {
  assert.equal(ftsQuery(['a"b', "c"]), 'text : ("ab" OR "c")');
});

test("tool-only turns are stored but never match a keyword search", () => {
  const { dir, db } = fixture();
  try {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM turns").get() as any).n;
    assert.equal(n, 7);
    const hits = searchTurns(db, ["bash"], { k: 10 });
    assert.deepEqual(hits.map((h) => h.entry), ["u3"], "only the user's prose mentions bash; the [tool bash] stubs must not match");
  } finally { db.close(); rmSync(dir, { recursive: true }); }
});

test("an exchange pairs a user message with the agent's final prose answer", () => {
  const { dir, db } = fixture();
  try {
    const u1 = db.prepare("SELECT seq FROM turns WHERE entry = 'u1'").get() as any;
    assert.equal(answerFor(db, "s1", u1.seq)?.entry, "a3", "last prose before the next user message, not the first");
    const a3 = db.prepare("SELECT seq FROM turns WHERE entry = 'a3'").get() as any;
    assert.equal(questionFor(db, "s1", a3.seq)?.entry, "u1");
    assert.match(embedDocText({ text: "q", answer: "a" }), /^User: q\n\nAgent: a$/);
  } finally { db.close(); rmSync(dir, { recursive: true }); }
});

test("only closed exchanges are pending a vector", () => {
  const { dir, db } = fixture();
  try {
    const p = pendingVectors(db, 10);
    // u3 is the newest message with no later user turn: still open.
    assert.deepEqual(p.map((r) => r.text).sort(), ["ok fix the search then", "why does the qwen picker return zero items for the collapse step"].sort());
    const u1 = p.find((r) => r.text.startsWith("why"))!;
    assert.equal(u1.answer, "The search hands it junk passages; it is right to refuse them.");
  } finally { db.close(); rmSync(dir, { recursive: true }); }
});

test("VectorCache finds the nearest int8 row and refreshes rows written out of order", () => {
  const { dir, db } = fixture();
  try {
    const unit = (xs: number[]) => { const v = Float32Array.from(xs); const n = Math.hypot(...xs); return v.map((x) => x / n); };
    const put = db.prepare("INSERT INTO vecs(rowid, model, dims, v) VALUES(?,?,?,?)");
    const store = (rowid: number, v: Float32Array) => { const q = quantize(v); put.run(rowid, "t", q.length, new Uint8Array(q.buffer)); };
    store(5, unit([1, 0, 0, 0]));
    store(6, unit([0, 1, 0, 0]));
    const vc = new VectorCache(); vc.dims = 4;
    assert.equal(vc.reload(db), 2);
    const top = vc.search(unit([0.1, 1, 0, 0]), 1);
    assert.equal(top[0].rowid, 6);
    assert.ok(top[0].cos > 0.99);
    store(2, unit([0, 0, 1, 0])); // lower rowid than the max already loaded
    vc.refresh(db);
    assert.equal(vc.n, 3);
    assert.equal(vc.search(unit([0, 0, 1, 0]), 1)[0].rowid, 2);
  } finally { db.close(); rmSync(dir, { recursive: true }); }
});
