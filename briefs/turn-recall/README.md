# Turn recall: briefs for the M5 Pi sessions

Written 2026-12-03 on hive. Worked from **new Pi sessions on m5pi.dev** so the work dogfoods the
memory it builds: each of those sessions loads `circadian-turn.ts` in shadow mode and logs a row to
`~/circadian/logs/turn.jsonl` on every operator message.

## What exists (checked 2026-12-03 ~21:30 CST)

| Item | State |
|---|---|
| Code | `src/turn.ts` (632 lines), `src/turnlog.ts` (480), `src/circadian-turn.ts` (92), `src/turnlog.test.ts` (97). Committed on hive as `b652162`, **not pushed** (hive `main` is 1 ahead of `origin/main` = `57b0475`). |
| M5 checkout `~/circadian` | HEAD `32c6929` (2 behind origin). The 3 source files sit there **untracked**, byte-identical to `b652162`. |
| Pi hook | `~/.pi/agent/settings.json` line 4 on M5. Mode `shadow` (default). Only sessions started after 19:10 on Dec 3 load it. |
| Index `~/circadian/turns/turns.db` | 66,436 turns; **6,038 vectors (9%)**. FTS5 over `text` and `tools` separately. |
| Telemetry `logs/turn.jsonl` | 3 rows, all `harness: cli`, from hand runs. No live Pi rows yet. |
| Pickers | `raw` (no model), `jev` (TypeSafe System One, key in `~/.config/circadian/env`, 0.10–0.17 s measured), `qwen` (30B on :10240, 2–18 s). `rerank` was never built and is dropped unless the readout shows Jev missing things. |
| End-to-end | 0.97 s on M5 with Jev (embed query 0.28 s, FTS 0.16 s, Jev 0.17 s). |

## The known problem

Candidates are junk, so every picker correctly rejects them. For "why is quinn returning zero items
when picking passages", Jev scored all 20 candidates 0.05–0.18. They were "hi gemini, let's start a
new session", "Reply with exactly the word OK", tab-title prompts. Causes: machine-made turns in the
index, and 91% of turns have no vector so they can only match on shared words.

## Briefs and order

| # | Brief | After | Est. |
|---|---|---|---|
| 01 | [Sync M5 and build a fixed recall eval](01-sync-and-recall-eval.md) | — | 1 session |
| 02 | [Keep machine-made turns out of the index](02-noise-filter.md) | 01 | 1 session |
| 03 | [Finish the embedding backfill, yielding to live turns](03-embedding-backfill.md) | 02 | build 1 session, run ~2.5 h |
| 03b | [Put exact matches back on top](03b-rank-exact-first.md) | 03 | 1 session |
| 04 | [Shadow readout after a day of use](04-shadow-readout.md) | 03b + ≥1 day of Pi use | 1 session |
| 05 | [Design: latest-on, not best-row](05-latest-on-design.md) | 03b (best after 04) | 1 session, doc only |

01 is first because every later change must be measured against the same probe set.

## Rules for every brief

- **Start a new Pi session on m5pi.dev for each brief.** Do not reuse sessions started before Dec 3 19:10 (PIDs 7551, 20423); they do not load the hook.
- **Stay shadow.** Never set `CIRCADIAN_TURN_MODE=inject`. Switching to inject is the operator's decision after brief 04.
- **Done is shown, not felt.** Every result reports numbers from `turn.ts recall`, the eval, or `turn.ts stats`, before and after.
- **Do not touch** wake/graze/sleep, `circadian-mind.ts`, SELF.md, the ledger, or the two running Pi sessions.
- **Commit** each brief's work in `~/circadian` with a message naming the brief. Do not push; pushing to GitHub is the operator's call.
- **Cleanup (operator agreement, `~/.claude/CLAUDE.md`):** record every process, temp dir and file you create, with PID/path, when you create it. Remove it at the level you created it. Prove it is gone with `ps`/`ls`. List created items and the proof in your final report. Long runs go in the background with their PID written down.

## Status (2026-12-04 ~10:40 CST)
01 `ed010be` ✅ · 02 `6e439d5` ✅ · 03 `43bd794` ✅ (Recall@20 7→16/24, MRR 0.292→0.249, exact MRR 0.500→0.231) ·
03b `f0b8703` ✅ (W_LEX=W_VEC=1.0; Hits@20 16→21/24, MRR 0.249→0.577, exact MRR 0.231→0.667) ·
04 waits on ~1 day of normal Pi use (run ~2026-12-05). 05 after 04. 04 extended with latest-on probes,
unprompted wins, source checks and timeout counts. Watch: live shadow turns still hit the 3 s embed timeout.
