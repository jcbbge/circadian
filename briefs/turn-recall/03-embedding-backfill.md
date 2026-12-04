# 03 — Finish the embedding backfill, yielding to live turns

> Mode: FEATURE + RUN. After 02 (so pruned noise is never embedded). M5, new Pi session on m5pi.dev.

## 1. Objective
Give every remaining prose turn a vector so retrieval matches meaning, not shared words, without
slowing the operator's live turns while it runs.

## 2. Context
- 6,038 of 66,436 turns have vectors (before pruning). The previous backfill stopped partway.
- Embedding model `Qwen3-Embedding-4B-4bit-DWQ` on `127.0.0.1:10240`, the same server the live hook
  uses for query embedding (0.28 s) and `catchUp()` (8 rows after each turn). Estimated ~2.5 h for the rest.
- `bun src/turn.ts embed [--limit N]` exists, stops cleanly on SIGTERM/SIGINT, and prints a JSON progress line per 512 rows.

## 3. Reuse
- `embedPending()` already takes a `shouldStop` callback.
- The hook already knows when a turn starts and ends.

## 4. Scope
1. **Yield signal.** The hook touches `~/circadian/turns/.live` (mtime) at the start of each turn and
   again when it finishes. `embed` checks it between batches and sleeps while it is younger than N
   seconds (default 20). Log every pause (start, length) in the embed output.
2. Measure contention: with the backfill running, time 5 `turn.ts recall` runs vs 5 with it paused.
   Report `embed_query_ms` and `total_ms` for both.
3. Run the backfill in the background: `nohup bun src/turn.ts embed > logs/embed-backfill-YYYYMMDD.jsonl 2>&1 &`.
   **Write the PID down when it starts.** Check progress from the log, not by re-launching.
4. When it ends, confirm the PID is gone (`ps -p PID`) and `vectors` ≈ prose turns.

## 5. Requirements
- The live hook's query embedding must not exceed its 3 s timeout because of the backfill.
- If the server errors repeatedly, the run stops and says so; it does not spin.

## 6. Constraints
- One backfill process at a time. Before starting, check none is running (`pgrep -f "turn.ts embed"`).
- Do not change the embedding model or dimension.

## 7. Acceptance
- `sqlite3 turns/turns.db "select count(*) from vecs"` vs prose-turn count, before and after.
- `turn.ts eval` after the backfill, recorded in `docs/TURN-EVAL.md`, with `voice-typo` broken out.
- Contention numbers from step 2.
- Final report: backfill PID, start/end time, rows embedded, pauses, proof the PID exited, log path.

## Addendum (2026-12-03, after brief 02)

Measured on M5 after commit `6e439d5`:

- The index has 65,697 turns, but 48,506 have empty text (tool-only assistant turns). Only 17,191 have text, and 5,162 of those are embedded. **The real backfill is about 12,029 turns, not ~60,400.** Do not embed empty rows. Report the count you embedded against 12,029.
- Pi test-fixture rows survived brief 02's filter: `root`, `target`, `root reply`, `target reply`, `fork callback message` (53 each) and `CAIRN` (39). Exclude them before embedding so you don't spend vectors on them; use the same reviewed-exclusion approach brief 02 used and report what you removed.
- Brief 02 left recall at 7/24 (MRR 0.292). This brief is the one expected to move the paraphrase (0/6) and voice-typo (1/6) rows. Report the eval before and after, both runs free of embedding errors.
