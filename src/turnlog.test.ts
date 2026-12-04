// turnlog.test.ts — the raw turn log: prose/tool split, exchange pairing,
// keyword scoping and the int8 vector scan. Real SQLite in a temp dir, real
// session-file fixtures; no mocks of the code under test.
// Run: node --test src/turnlog.test.ts   (bun is not on hive or M5)
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SCHEMA_VERSION, VectorCache, answerFor, embedDocText, embedPending, ftsQuery, isNoiseTurn, messageParts,
  openTurnDb, pendingVectors, pruneNoiseTurns, quantize, questionFor, searchTurns, syncTurns,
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

const titlePrompt = `Generate a concise tab title for this coding chat.
Rules:
- 2 to 5 words.
- Title Case.
- Describe the actual task, not the wording style.
- Do not copy the user's prompt verbatim.
- Do not inspect files or run commands.
- Return only the title, with no quotes or punctuation.

User prompt:
hi claude`;

for (const [rule, noise, keep] of [
  ["tab_title", [titlePrompt], ["Generate a concise tab title for this coding chat and explain your choice."]],
  ["session_naming", ["Hello from the new session!"], ["Hello from the new session! Continue the migration."]],
  ["exact_reply", ["Reply with exactly: one", "Reply with exactly the word OK and then stop. Do not run any commands.",
    "Reply with exactly one word: PONG", "print the word CAIRN and stop"], ["Reply with exactly the affected paths from the log."]],
  ["greeting", ["hi", "hello", "hi gemini. lets start a new session."], ["hi gemini. lets start a new session about the release."]],
  ["model_identity", ["is this chat gippity 5.4?", "What model are you?"], ["What model are you? I need this for the benchmark."]],
  ["short_filler", ["hmm", "um"], ["", "fix", "pwd", "go", "y", "3", "?"]],
] as const) {
  test(`noise rule ${rule} rejects boilerplate but preserves real content`, () => {
    for (const text of noise) {
      assert.equal(isNoiseTurn({ role: "user", text }), rule, text);
      assert.equal(isNoiseTurn({ role: "assistant", text }), null, text);
    }
    for (const text of keep) assert.equal(isNoiseTurn({ role: "user", text }), null, text);
  });
}

test("fixture exclusions require role, exact text and fixture provenance", () => {
  const project = "/var/folders/m5/T/pi-2860-1778714342038-6esl6x9dwh4";
  for (const text of ["root", "target", "fork callback message"]) {
    assert.equal(isNoiseTurn({ role: "user", text, project }), "pi_fixture");
    assert.equal(isNoiseTurn({ role: "user", text, project: "/Users/jrg/circadian" }), null);
  }
  for (const text of ["root reply", "target reply"]) {
    assert.equal(isNoiseTurn({ role: "assistant", text, project }), "pi_fixture");
    assert.equal(isNoiseTurn({ role: "user", text, project }), null);
  }
  assert.equal(isNoiseTurn({ role: "assistant", text: "CAIRN", project: "/Users/jrg/cairn", seq: 1 }), "cairn_fixture");
  assert.equal(isNoiseTurn({ role: "assistant", text: "CAIRN", project: "/Users/jrg/cairn", seq: 5 }), null);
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

test("only prose is pending a vector, and a user exchange must be closed", () => {
  const { dir, db } = fixture();
  try {
    const p = pendingVectors(db, 10);
    // u3 is the newest message with no later user turn: still open.
    assert.deepEqual(p.map((r) => r.text).sort(), [
      "ok fix the search then", "why does the qwen picker return zero items for the collapse step",
      "Let me look.", "The search hands it junk passages; it is right to refuse them.",
      "Done: tool stubs are dropped from the index.",
    ].sort());
    assert.equal(embedDocText(p.find((r) => r.text === "Let me look.")!), "Agent: Let me look.");
    const u1 = p.find((r) => r.text.startsWith("why"))!;
    assert.equal(u1.answer, "The search hands it junk passages; it is right to refuse them.");
  } finally { db.close(); rmSync(dir, { recursive: true }); }
});

test("embedding checks for a live turn again between requests", async () => {
  const { dir, db } = fixture();
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async (_url, options) => {
    requests++;
    assert.equal(JSON.parse(String(options?.body)).input.length, 1);
    return Response.json({ data: [{ index: 0, embedding: [1, 2, 3] }] });
  }) as typeof fetch;
  try {
    const r = await embedPending(db, 5, 1, () => requests > 0);
    assert.equal(r.error, undefined);
    assert.equal(r.rows, 1);
    assert.equal(requests, 1);
    assert.equal(pendingVectors(db, 10).length, 4);
  } finally {
    globalThis.fetch = original;
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test("incremental sync skips noise but preserves the reply and both exchange boundaries", () => {
  const { dir, db } = fixture();
  try {
    const path = join(dir, "sessions", "--proj--", "s1.jsonl");
    appendFileSync(path, [msg("a5", "assistant", "Use the shell for local automation."),
      msg("u4", "user", "reply with exactly: sapphire"), msg("a6", "assistant", "The sapphire export failed because the path changed.")].join("\n") + "\n");
    assert.deepEqual(syncTurns(db, { only: [path] }).noise_skipped, { exact_reply: 1 });
    assert.deepEqual(syncTurns(db, { only: [path] }).noise_skipped, {});
    const a6 = db.prepare("SELECT seq FROM turns WHERE entry = 'a6'").get()!;
    assert.equal(questionFor(db, "s1", Number(a6.seq)), undefined);
    const u3 = db.prepare("SELECT seq FROM turns WHERE entry = 'u3'").get()!;
    assert.equal(answerFor(db, "s1", Number(u3.seq))?.entry, "a5");
    assert.equal(pendingVectors(db, 20).find((r) => r.text.includes("bash scripts"))?.answer, "Use the shell for local automation.");
    assert.deepEqual(searchTurns(db, ["sapphire"], { k: 5 }).map((r) => r.entry), ["a6"]);
    writeFileSync(path, JSON.stringify({ type: "session", id: "s1" }) + "\n" + msg("u5", "user", "Keep this new question about exports") + "\n");
    assert.equal(syncTurns(db, { only: [path] }).files_reset, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM excluded_users").get()!.n, 0);
  } finally { db.close(); rmSync(dir, { recursive: true }); }
});

test("prune dry-run leaves v3 unchanged; migration preserves retained turns and vectors", () => {
  const { dir, db } = fixture();
  const path = join(dir, "turns.db");
  try {
    db.exec("DROP TABLE excluded_users; PRAGMA user_version = 3");
    db.exec(`INSERT INTO turns(rowid, session, entry, seq, role, lane, path, text) VALUES
      (100, 's1', 'u4', 7, 'user', 'operator', '/fixture', 'reply with exactly: sapphire'),
      (101, 's1', 'a4b', 8, 'assistant', 'operator', '/fixture', 'The export is ready to verify.');
      INSERT INTO vecs VALUES (1,'test',1,x'01'),(100,'test',1,x'01');`);
    const readOnly = openTurnDb(path, { readOnly: true });
    try {
      assert.equal(pruneNoiseTurns(readOnly, { dryRun: true }).removed, 0);
      assert.equal(readOnly.prepare("PRAGMA user_version").get()!.user_version, 3);
      assert.deepEqual(searchTurns(readOnly, ["sapphire"], { k: 5 }).map((r) => r.entry), ["u4"]);
    } finally { readOnly.close(); }
    const migration = openTurnDb(path);
    try {
      assert.deepEqual(pruneNoiseTurns(migration), { dry_run: false, matched: 1, removed: 1, by_rule: { exact_reply: 1 } });
      assert.equal(migration.prepare("PRAGMA user_version").get()!.user_version, SCHEMA_VERSION);
      assert.deepEqual(migration.prepare("SELECT rowid FROM vecs").all().map((r) => r.rowid), [1]);
      assert.deepEqual(searchTurns(migration, ["sapphire"], { k: 5 }), []);
      assert.equal(questionFor(migration, "s1", 8), undefined);
      assert.equal(answerFor(migration, "s1", 6), undefined);
      assert.equal(migration.prepare("SELECT entry FROM turns WHERE rowid = 101").get()!.entry, "a4b");
      assert.equal(pruneNoiseTurns(migration).removed, 0);
    } finally { migration.close(); }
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
    db.exec("DELETE FROM vecs WHERE rowid = 2");
    vc.refresh(db);
    assert.equal(vc.n, 2);
  } finally { db.close(); rmSync(dir, { recursive: true }); }
});
