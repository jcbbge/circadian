# 04 — Shadow readout after a day of use

> Mode: ANALYSIS, no code changes unless a bug blocks the readout. After 03 **and 03b**, and at least one day
> of normal Pi use on m5pi.dev after 03b is committed. New Pi session on m5pi.dev.

## 1. Objective
Give the operator what they need to decide whether to switch from shadow to inject, and with which picker.

## 2. Context
- Every live operator turn in a post-19:10 Pi session writes a `turn.jsonl` row: stage timings, corpus
  size, retrieval mix (lex/vec/both, top cosine), and every picker's result on the same candidates.
- `bun src/turn.ts stats [--json] [--harness pi]` already prints pickers, stages and latency by corpus size.
- Latency as the log grows is the operator's main concern.

## 3. Scope
1. `turn.ts stats --harness pi` and `--json`; exclude `cli` rows from the headline.
2. **Latency:** total p50/p95/max and per stage, by corpus-size bucket. Flag any stage that grows with corpus size.
3. **Pickers:** for `raw`, `jev`, `qwen`: n, ok rate, items p50, ms p50/p95, agreement with raw.
4. **Relevance:** sample 15 live turns. For each, show the operator's message, the would-be packet from
   each picker, and your judgement (relevant / partly / noise) with a one-line reason. Mark it clearly as
   one reader's judgement, not ground truth.
5. **Eval:** current `turn.ts eval` numbers next to the 01 baseline and the 02/03 results.
6. **Query-embed timeouts:** how many live turns hit the 3 s `embed_query` timeout (and so ran with
   no vectors). Rate, p95/max of `embed_query_ms`, and whether it clusters by time or corpus size.
7. **Latest-on probes (new probe kind `latest`):** add 6–10 probes to `fixtures/turn-eval.jsonl` where
   the answer changed over time and a later turn or record corrected an earlier one. Example: "how many
   turns still need embeddings" → expect the brief-03 result (0 left / 11,894 embedded), with the
   ~60,400 and 12,029 turns marked `superseded`. Score: pass only if the current answer outranks every
   superseded one. Keep the old 24 probes unchanged; report `latest` as its own row. This is a new
   measurement, so expect it to fail today; that is the point.
8. **Unprompted wins:** in the 15 sampled turns plus whatever the logs allow, count packets whose
   passage the operator's message did not name but the agent's reply then used. Method and caveats
   stated; one reader's judgement.
9. **Source checks:** how often the agent called `memory_expand` (or otherwise read the full turn)
   after a packet, instead of trusting the snippet. If the telemetry can't show it, say UNKNOWN and
   name the log field that would.
10. **Recommendation:** inject or not, which picker, what budget (`CIRCADIAN_TURN_BUDGET_MS`), and what
   would change the answer. Say UNKNOWN where the data can't support a claim.

## 4. Constraints
- Do not switch to inject. Do not change settings.json.
- The only code change allowed is adding `latest` probes and scoring that kind in `turn-eval.ts`.

## 5. Acceptance
- `docs/TURN-READOUT-YYYYMMDD.md` committed, holding sections 2–10 with the raw numbers.
- Final report: the recommendation in three lines plus the table, and cleanup proof.

## Background for 3.7–3.9 (added 2026-12-04)
Vitoria Lima, "Memory and Dreams" (X, 2025-11-25), endorsed by the operator: the question is "what is
the latest on this?", not "what does this one row say?"; memory stores rot through duplicates,
contradictions and stale entries; judgement means knowing when to go back to the primary source; and the
win is surfacing what the operator "did not know to ask for". 3.7–3.9 measure those. Design of the fix
is brief 05, not this brief.
