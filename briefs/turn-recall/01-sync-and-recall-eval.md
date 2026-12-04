# 01 — Sync M5 to b652162 and build a fixed recall eval

> Mode: CHORE + FEATURE. Work on M5 in `~/circadian`, from a new Pi session on m5pi.dev.

## 1. Objective
Put M5's checkout on the committed code, then build a small fixed probe set that scores retrieval, so
briefs 02–04 are judged by the same numbers instead of by impression.

## 2. Context
- M5 `~/circadian` is at `32c6929`; hive `~/projects/circadian` is at `b652162` (unpushed). The three
  turn files on M5 are untracked and identical to `b652162` (sha1 checked).
- M5 can reach hive over ssh (`ssh hive true` works).
- Today the only quality signal is hand runs of `turn.ts recall … --candidates`.
- The operator dictates by voice. Transcriptions misspell names: "Quinn" for Qwen, "Jeff" for Jev,
  "circadian" variants. Retrieval has to survive that.

## 3. Reuse
- `bun src/turn.ts recall <text> --candidates` already prints candidates with `via` (lex/vec/both),
  cosine and role. `runTurn()` returns `record.retrieval` and `candidates`.
- Telemetry already writes `retrieval` per row; `turn.ts stats` summarises it.

## 4. Scope
**Step A — sync (no code):**
1. Verify the three untracked files still match hive: `shasum src/{turn,turnlog,circadian-turn}.ts` vs `ssh hive 'cd ~/projects/circadian && sha1sum src/…'`.
2. Move them aside (record the temp path), `git fetch hive:/home/jrg/projects/circadian main` (or the ssh URL form that works), `git merge --ff-only FETCH_HEAD`, confirm HEAD is `b652162`, then delete the moved-aside copies.
3. Leave other untracked items (`briefs/rem-recovery/`, `logs/contamination-audit-20261026.md`, `turns/`) alone.
4. `bun test src/turnlog.test.ts` passes (6 tests at `b652162`).

**Step B — eval:**
1. `fixtures/turn-eval.jsonl`: 20–30 probes. Each row: `query`, `expect` (one or more session+entry ids, or a session id plus a substring, that a good answer must surface), `kind` (`exact`, `voice-typo`, `paraphrase`, `old`). Pick real moments from `turns.db`: decisions, rulings, named bugs. At least 6 `voice-typo` probes ("why is quinn returning zero items", "jeff api key", …).
2. `turn.ts eval [--json]`: runs retrieval only (no picker, no telemetry row in the live log) for every probe and reports recall@10 and recall@20 over candidates, MRR, by `kind`, plus per-probe hit/miss and total time. Exit non-zero only on crash, not on a low score.
3. Record the **baseline** in `docs/TURN-EVAL.md`: date, commit, corpus size, vector count, the table.

## 5. Requirements
- Eval writes nothing to `logs/turn.jsonl` (point `CIRCADIAN_TURN_LOG` at a temp file or bypass the writer).
- Probes are chosen from what the operator actually said; no invented ground truth. If you can't find a real target for a probe, drop it.
- The eval must run in under 60 s on M5.

## 6. Constraints
- Do not change ranking or the index in this brief. Measure only.

## 7. Acceptance
- `git -C ~/circadian log -1` shows `b652162` before your own commit, then your commit on top.
- `bun src/turn.ts eval` prints the table; `docs/TURN-EVAL.md` holds the baseline.
- Final report: baseline numbers, the probe list summary, cleanup list with proof.
