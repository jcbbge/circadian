import { test } from "node:test";
import assert from "node:assert/strict";
import { expand, type Candidate } from "./turn.ts";
import { EMBED_DIMS, EMBED_MODEL, openTurnDb, quantize } from "./turnlog.ts";

test("exact-wording turn ranks first ahead of a vector-only match", async () => {
  const db = openTurnDb(":memory:");
  const originalFetch = globalThis.fetch;
  const originalHome = process.env.CIRCADIAN_HOME;
  try {
    process.env.CIRCADIAN_HOME = "/dev/null"; // No mind units in this fixture.
    const prompt = "Why did the archive restore stall?";
    const insert = db.prepare(`INSERT INTO turns (session, entry, seq, role, lane, path, text)
      VALUES (?, 'u1', 1, 'user', 'operator', 'fixture', ?)`);
    insert.run("exact", prompt);
    const { lastInsertRowid } = insert.run("related", "Recovering the backup took too long.");
    const v = new Float32Array(EMBED_DIMS);
    v[0] = 1;
    db.prepare("INSERT INTO vecs VALUES (?, ?, ?, ?)").run(lastInsertRowid, EMBED_MODEL, EMBED_DIMS, quantize(v));
    globalThis.fetch = async () => Response.json({ data: [{ index: 0, embedding: Array.from(v) }] });

    const rec = {
      lens: "all", terms: 0, spans: {}, candidates: { turns: 0, mind: 0, sent: 0, sent_chars: 0 },
      retrieval: { lex: 0, vec: 0, both: 0, lex_only: 0, vec_only: 0, vec_ok: false, vec_rows_in_memory: 0 },
    };
    const candidates: Candidate[] = [];
    await expand(db, { prompt, mode: "shadow", lane: "operator" }, rec, candidates);
    assert.equal(rec.retrieval.vec_ok, true);
    assert.deepEqual(candidates.map(({ ptr, via }) => [ptr, via]), [
      ["pi:exact#u1", "lex"],
      ["pi:related#u1", "vec"],
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalHome === undefined) delete process.env.CIRCADIAN_HOME;
    else process.env.CIRCADIAN_HOME = originalHome;
    db.close();
  }
});
