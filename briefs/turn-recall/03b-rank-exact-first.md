# 03b — Put exact matches back on top without losing the new hits

> Mode: SMALL CODE CHANGE in `src/turn.ts` ranking only. After 03 (`43bd794`). Before the day of use
> that 04 measures. New Pi session on m5pi.dev.

## 1. Objective
Brief 03 raised Recall@20 from 7/24 to 16/24, but MRR fell from 0.292 to 0.249 and **exact MRR fell from
0.500 to 0.231**: an exact-wording query that used to rank its turn first now ranks it lower, under
passages that are only similar in meaning. Fix the ranking so exact matches come first again while the
new vector hits stay in the top 20.

## 2. Context (checked on M5 2026-12-04 ~00:50 CST, HEAD `43bd794`)
- Fusion lives in `expand()` in `src/turn.ts` (~line 374): reciprocal-rank fusion, `RRF_K = 60`,
  `K_LEX = K_VEC = 24`, then a per-role multiplier `W_ROLE`.
- `W_VEC = 1.3`, `W_LEX = 1.0` (line 80, comment: "meaning counts for more: voice typos break words").
  That weight was set when 9% of turns had vectors. At 100% coverage, vector hits flood the list.
- RRF throws away *how strong* a match was: a cosine of 0.92 and 0.55 at the same rank score the same,
  and a near-verbatim FTS hit scores the same as a weak one. `vectorHits` already returns the cosine;
  FTS5 can return `bm25()`.
- Baseline to beat is the 03 "after" row in `docs/TURN-EVAL.md`:

| Kind | Hits@10 | Hits@20 | MRR |
|---|---:|---:|---:|
| Overall | 9/24 | 16/24 | 0.249 |
| Exact | 3/6 | 5/6 | 0.231 |
| Voice typo | 2/6 | 6/6 | 0.233 |
| Paraphrase | 1/6 | 2/6 | 0.032 |
| Old | 3/6 | 3/6 | 0.500 |

## 3. Scope
1. **Diagnose first, then change.** For each exact probe, print its rank in the lex list, its rank in
   the vec list, its fused score, and what outranked it. Put that table in the result. Say which cause
   it shows (vec weight, lost match strength, role multiplier, something else) before touching code.
2. Try, one at a time, measured each time with `bun src/turn.ts eval --json`:
   a. `W_VEC` back to 1.0 (or lower).
   b. A strong-lexical boost: when a turn is in the top few lex hits *and* shares a long run of the
      query's words (or its bm25 is far ahead of the next), it gets a bonus that RRF alone can't give.
   c. Cosine-aware fusion: scale the vec term by cosine (or drop vec hits below a floor), so weak
      meaning-only hits stop outranking strong keyword hits.
   Keep the simplest variant that meets acceptance. Do not stack all three unless the numbers need it.
3. Add a test that pins the chosen behaviour: an exact-wording probe ranks its turn first.

## 4. Constraints
- Ranking code only. Do not change the probes in `fixtures/turn-eval.jsonl`, the embedding model or
  dimension, the index contents, pickers, or the hook. Stay shadow.
- No tuning against one probe. If a change helps one kind and hurts another, report it; don't hide it.
- Every compared eval run must have **zero query-embedding errors**. Brief 03 saw intermittent 3 s
  query timeouts even with no backfill running: count them across all your runs and report the rate
  (runs attempted, runs with ≥1 timeout, which probes). Don't fix them here; 04 measures them live.

## 5. Acceptance
- Exact MRR **≥ 0.500** and overall Hits@20 **≥ 16/24**, both from one clean eval run.
- Voice-typo Hits@20 stays 6/6. Paraphrase and Old don't drop.
- Full before/after table per kind added to `docs/TURN-EVAL.md`, with the diagnosis table from 3.1.
- Tests pass on Bun and Node. Committed in `~/circadian` as "Brief 03b: …", not pushed.
- If acceptance can't be met, commit nothing to the ranker; report the best variant's numbers and why.
- Final report: the variant chosen and why, the table, timeout count, cleanup proof per README rules.
