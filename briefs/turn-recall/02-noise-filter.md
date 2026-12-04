# 02 — Keep machine-made turns out of the index

> Mode: FEATURE. After 01. M5 `~/circadian`, new Pi session on m5pi.dev.

## 1. Objective
Stop boilerplate turns from becoming candidates. They crowd out real conversation and look similar to
almost any short question.

## 2. Context
Observed candidates for a real question: "hi gemini, let's start a new session", "Reply with exactly
the word OK", automatic tab-title prompts, "is this chat gippity 5.4?". Tool output is already split into
the `tools` column; the remaining noise is in `text`.

## 3. Reuse
- `syncTurns()` / `messageParts()` / `clip()` in `src/turnlog.ts` are the write path.
- `isDroneOpening()` in `src/provenance.ts` already recognises worker openings; follow its style.
- The `turns_ad` trigger already deletes FTS rows and vectors when a turn is deleted.

## 4. Scope
1. **Survey first.** Query `turns.db` for the most frequent exact `text` values and the short-turn length
   distribution. Write the top 30 patterns and their counts into the commit message or `docs/TURN-EVAL.md`.
2. `isNoiseTurn(row)` in `turnlog.ts`: tab-title / session-naming prompts, "Reply with exactly …" probes,
   bare greetings, model-identity pings, and prose under a length floor you choose from the survey.
   Each rule is a named pattern so telemetry can count which rule fired.
3. Apply at sync time (skip insert) and once to existing rows (a `turn.ts prune [--dry-run]` command).
   Run `--dry-run` first and record counts per rule.
4. Keep noise out of search, not out of history: an excluded **user** turn's following assistant turn
   stays if it is real prose.

## 5. Requirements
- No real operator content removed. From the dry run, sample 30 rows marked noise and check each by eye;
  report how many were wrong. If any rule has a wrong hit, tighten it before pruning.
- Bump the schema/version marker if sync behaviour changes, so re-sync is deterministic.

## 6. Constraints
- Back up `turns.db` before pruning (record the path); delete the backup after acceptance, or say why it stays.

## 7. Acceptance
- `turn.ts eval` before vs after, same probe set, in `docs/TURN-EVAL.md`.
- `turn.ts recall "why is quinn returning zero items when picking passages" --candidates` no longer
  lists greeting/probe/tab-title turns.
- Tests added for each rule in `turnlog.test.ts`; all tests pass.
- Final report: rows removed per rule, the 30-row spot check result, eval delta, cleanup proof.
