# Turn recall eval — Brief 01 baseline

Measured 2026-12-03 CST on M5 (Bun 1.3.14). Retrieval baseline: `b652162`
(unchanged ranking, with the Brief 01 eval harness). The live corpus contained
66,471 turns, 18,058 prose turns, 1,993 sessions and 6,040 vectors (9.1% of
all turns). The full-vector-success run took **7.55 s** (24/24 query embeddings).

| Kind | Probes | Hits @10 | Hits @20 | Recall@10 | Recall@20 | MRR |
|---|---:|---:|---:|---:|---:|---:|
| Overall | 24 | 7 | 7 | 29.2% | 29.2% | 0.292 |
| Exact | 6 | 3 | 3 | 50.0% | 50.0% | 0.500 |
| Voice typo | 6 | 1 | 1 | 16.7% | 16.7% | 0.167 |
| Paraphrase | 6 | 0 | 0 | 0.0% | 0.0% | 0.000 |
| Old | 6 | 3 | 3 | 50.0% | 50.0% | 0.500 |

All seven hits ranked first. The first table-mode run took 12.95 s with two
query-embedding timeouts; it returned the same scores via the normal lexical
fallback on those probes. Compare runs with zero vector errors for the later
briefs.

## Reproduce

```sh
bun src/turn.ts eval
bun src/turn.ts eval --json
```

The eval uses the existing candidate order (up to 16 fused turn candidates,
then up to four mind candidates). It opens the turn DB read-only and holds a
read snapshot. It does not sync, backfill, invoke pickers or write telemetry.
`CIRCADIAN_TURN_DB` can point to a different corpus. The JSON report includes
corpus counts, vector errors, each query’s first matching rank and total time.
A low score is not a command failure.

`fixtures/turn-eval.jsonl` is fixed across briefs 02–04. The 24 probes come from
real operator exchanges dated April 16–December 3, 2026; each names two acceptable
candidate pointers (the operator turn and its final reply). All 48 pointers
were checked against the source database. A query hits at K when at least one
of its exact pointers appears in the first K candidates. MRR is the mean of
`1 / first matching rank` within the first 20 candidates, counting misses as zero.
Mind entries and unaddressed partner excerpts do not count as pointer hits.
