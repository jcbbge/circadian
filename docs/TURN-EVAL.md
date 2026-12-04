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

## Brief 02 — boilerplate filter

Paired M5 run (2026-12-03 CST): two copies of the same pre-prune snapshot,
with live sync and embedding catch-up disabled for the candidate comparison.
The same 24 eval probes had zero query-embedding errors in both runs. Every
probe retained its exact before rank or miss, and all 48 expected pointers
were still present in the live DB after prune.

| Kind | Hits @10 / @20 (before → after) | Recall@10 / @20 (before → after) | MRR (before → after) |
|---|---|---|---|
| Overall | 7 / 7 → 7 / 7 | 29.2% / 29.2% → 29.2% / 29.2% | 0.292 → 0.292 |
| Exact | 3 / 3 → 3 / 3 | 50.0% / 50.0% → 50.0% / 50.0% | 0.500 → 0.500 |
| Voice typo | 1 / 1 → 1 / 1 | 16.7% / 16.7% → 16.7% / 16.7% | 0.167 → 0.167 |
| Paraphrase | 0 / 0 → 0 / 0 | 0% / 0% → 0% / 0% | 0.000 → 0.000 |
| Old | 3 / 3 → 3 / 3 | 50.0% / 50.0% → 50.0% / 50.0% | 0.500 → 0.500 |

`turn.ts recall "why is quinn returning zero items when picking passages" --candidates`:
11 of 16 turn candidates matched the new rules before, versus **0 of 16** after,
including on the live DB. The replacement candidates were not necessarily relevant;
this filter did not improve the fixed-probe recall score.

| Rule | Dry-run matches | Live removals |
|---|---:|---:|
| `greeting` | 575 | 575 |
| `exact_reply` | 253 | 253 |
| `session_naming` | 53 | 53 |
| `tab_title` | 1 | 1 |
| `model_identity` | 1 | 1 |
| `short_filler` | 0 | 0 |
| **Total** | **883** | **883** |

Manual spot check: **0 false positives in 30 rows**. The sample covered distinct
text values (12 greetings, 15 exact replies, one session naming, one tab title,
one model identity), not just repeats of `hello`. Audited rowids:
`5737, 7650, 40509, 33622, 5963, 6216, 28251, 28940, 28942, 5971, 28944,
64323, 43695, 28946, 29240, 1653, 6092, 42012, 5987, 1, 42016, 44974, 44976,
6028, 5993, 30159, 29404, 11518, 29406, 26454`.

Live DB: **66,580 → 65,697** turns and **6,045 → 5,162** vectors. The migration
left zero orphan vectors and removed zero assistant rows. Follow-up dry run:
0 matches; SQLite `quick_check`: `ok`. The verified backup,
`~/circadian/turns/brief-02-check/pre-prune-live.db`, was removed after verification.
Prune updates v3 to v4 in place: it retains sync offsets and unaffected vectors.
An excluded user turn leaves only a sequence boundary in the index so retained
assistant text is not paired with the wrong question. Source session history is unchanged.

### Pre-prune corpus survey

Top 30 exact values grouped by role and text, with alphabetical tie-breaks;
`…` marks a truncated display, not a grouping rule.

| Role | Text | Count |
|---|---|---:|
| assistant | (empty; tool-only rows) | 48,506 |
| assistant | `one` | 646 |
| user | `hello` | 538 |
| assistant | `two` | 160 |
| assistant | `seed reply` | 106 |
| user | `again` | 106 |
| user | `seed` | 106 |
| user | `reply with exactly: one` | 71 |
| user | `y` | 58 |
| user | `reply with exactly: two` | 54 |
| assistant | `fork reply` | 53 |
| assistant | `hello reply` | 53 |
| assistant | `root reply` | 53 |
| assistant | `switch reply` | 53 |
| assistant | `target reply` | 53 |
| user | `Hello from the new session!` | 53 |
| user | `fork callback message` | 53 |
| user | `other` | 53 |
| user | `root` | 53 |
| user | `switch callback message` | 53 |
| user | `target` | 53 |
| user | `print the word CAIRN and stop` | 46 |
| assistant | `CAIRN` | 39 |
| assistant | `alpha` | 37 |
| user | `reply with exactly: alpha` | 37 |
| user | `New intercom message above.` | 29 |
| user | `Finish the work: make sure php artisan test passes. Then reply with a bullet list of …` | 25 |
| assistant | `beta` | 24 |
| user | `hi` | 24 |
| user | `reply with exactly: beta` | 24 |

| Characters | User rows | Assistant rows |
|---|---:|---:|
| 0 | 0 | 48,506 |
| 1–3 | 142 | 824 |
| 4–10 | 1,062 | 351 |
| 11–23 | 473 | 225 |
| 24–30 | 339 | 65 |
| 31–60 | 394 | 548 |
| 61+ | 3,638 | 10,013 |

Even the 1–3 character bucket includes commands (`fix`, `pwd`) and selections
(`y`, `3`). The three-character noise floor is limited to an explicit list of
hesitations (`uh`, `um`, `hm`, `hmm`), not all text in the bucket.

## Brief 03 — prose embedding backfill

M5 shadow-mode baseline (2026-12-03 CST): 65,816 turns, 17,203 prose rows,
5,166 vectors. All existing vectors belonged to user rows. The fixed 24-probe
before run took 4.61 s with zero embedding errors: overall 7/24 (MRR 0.292),
exact 3/6, voice-typo 1/6, paraphrase 0/6, old 3/6. All seven hits ranked first.

Reviewed exclusions: verified the five role/text pairs in Pi's temporary
fixture working directories and reviewed the 39 `CAIRN` assistant rows (all
at sequence 1 in the Cairn project, immediately following an excluded user
prompt). Dry run and live prune both matched 304 rows; a second dry run
matched zero. Exact `root`, `target`, `root reply`, `target reply`, and
`fork callback message` accounted for 53 rows each; `CAIRN` accounted for 39.
The prune removed 159 existing vectors. After prune: 65,512 turns, 16,899
prose rows, 5,007 vectors; **11,892 missing prose vectors**, versus the
addendum's earlier estimate of 12,029. Empty rows never enter the queue.
User embeddings still pair the prompt with the final answer; prose assistant
rows get their own vectors without changing the model, dimension, or ranker.

### Contention

Five identical `turn.ts recall` calls per condition, on the same fixed SQLite
copy, using the raw picker, with CLI sync inputs and catch-up disabled. The
live backfill was writing to the main DB against the shared local model. The
paused calls started only after the job logged `pause_start`, and all
finished before it resumed. Values are in milliseconds; all ten calls had
successful query embeddings.

| Condition | `embed_query_ms` runs | `total_ms` runs | Query / total median |
|---|---|---|---|
| Active | 493.2, 640.2, 518.3, 499.9, 448.4 | 955.4, 818.2, 673.9, 659.1, 607.0 | 499.9 / 673.9 |
| Paused | 407.6, 398.4, 349.6, 389.4, 340.4 | 589.6, 561.5, 518.2, 552.1, 498.2 | 389.4 / 552.1 |

The highest active embedding time (640.2 ms) was below the 3,000 ms timeout.
A fresh M5 Pi smoke turn ran in shadow, touched `.live` at both boundaries,
and logged a successful 546.6 ms query while the backfill was paused. The
later touch extended the same pause to 38.835 s. The backfill uses one
in-flight document at a time and defaults to a 20 s quiet window
(`CIRCADIAN_TURN_LIVE_QUIET_S`).

### Completed run and fixed-probe result

M5 PID **90958**, 2026-12-03 23:34:47 to 2026-12-04 00:02:23 CST
(27m 36s), `logs/embed-backfill-20261203.jsonl`. It stopped naturally with
`reason: exhausted`; `ps -p 90958` found no process. It added **11,894 vectors**
(98.9% of the original 12,029 estimate; the denominator changed after pruning
and live sync). There was one 38.835 s live pause and zero backfill errors.
A separate test on the temporary snapshot with an unreachable local endpoint
logged three consecutive failures, wrote no vectors, and exited with status 1.

Final index: **16,901 vectors / 16,902 prose turns** (65,538 total turns).
The one unembedded user exchange was still inside the 30-minute open window
at exhaustion. SQLite `quick_check` returned `ok`; no orphan, empty-text,
or wrong-dimension vector was present. All vectors are 1,024-dimensional
`Qwen3-Embedding-4B-4bit-DWQ`.

| Kind | Hits @10 (before → after) | Hits @20 (before → after) | MRR (before → after) |
|---|---:|---:|---:|
| Overall | 7/24 → 9/24 | 7/24 → 16/24 | 0.292 → 0.249 |
| Exact | 3/6 → 3/6 | 3/6 → 5/6 | 0.500 → 0.231 |
| Voice typo | 1/6 → 2/6 | 1/6 → 6/6 | 0.167 → 0.233 |
| Paraphrase | 0/6 → 1/6 | 0/6 → 2/6 | 0.000 → 0.032 |
| Old | 3/6 → 3/6 | 3/6 → 3/6 | 0.500 → 0.500 |

Both compared runs had zero query-embedding errors (4.61 s before, 4.44 s
after). Other eval attempts showed intermittent 3 s query timeouts even with
no backfill running and were excluded from the paired comparison. Recall@20
rose from 29.2% to 66.7%, but MRR fell: the larger vector corpus found more
acceptable passages without consistently ranking them first. The fixed probes
and ranking code were not changed.

## Brief 03b — exact matches first

Paired M5 eval, 2026-12-04 CST (Bun 1.3.14), on one read-only copy of the
live index: 65,578 turns, 16,909 prose rows, 16,903 vectors. The `43bd794`
ranker reproduced Brief 03's reported scores in 7.13 s; the final run took
4.80 s. Each run used the same 24 fixed probes and had zero embedding errors.

| Kind | Hits @10 (before → after) | Hits @20 (before → after) | MRR (before → after) |
|---|---:|---:|---:|
| Overall | 9/24 → 21/24 | 16/24 → 21/24 | 0.249 → 0.577 |
| Exact | 3/6 → 6/6 | 5/6 → 6/6 | 0.231 → 0.667 |
| Voice typo | 2/6 → 6/6 | 6/6 → 6/6 | 0.233 → 0.792 |
| Paraphrase | 1/6 → 4/6 | 2/6 → 4/6 | 0.032 → 0.302 |
| Old | 3/6 → 5/6 | 3/6 → 5/6 | 0.500 → 0.548 |

All 16 baseline hits stayed in the first 20. The five new hits were one exact,
two paraphrase and two old probes.

### Diagnosis before changing the ranker

L/V/S = lexical rank / vector rank / fused score after the role multiplier;
`–` means absent from that branch's top 24. The two expected pointers belong
to one exchange. Counts of rows ahead are after exchange deduplication and
within the turn-candidate cap of 16. The last column identifies the top row
and gives its L/V/S; probe names are shortened.

| Exact probe | Expected user L/V/S | Expected reply L/V/S | Eval rank before → after | What outranked the exchange before |
|---|---|---|---:|---|
| Pi Spine Dark fallback | 1/1/.03770 | 4/–/.01328 | 1 → 1 | Nothing |
| Codex rejected models | 1/–/.01639 | 5/–/.01308 | 12 → 2 | 10 vector-only, 1 dual; top: Codex-only config proposal (`042b745e`, 6/24/.02603) |
| Tuna dictation/Cmd+/ | 1/–/.01639 | 3/–/.01349 | 9 → 4 | 5 vector-only, 3 dual; top: Tuna skill saved (`53cfe4ef`, 4/5/.03028) |
| MadeWell stdio MCP API | 10/–/.01429 | 9/–/.01232 | miss → 4 | 15 vector-only, 1 lexical-only; top: “back to my original intent” (`1e17d5b3`, –/7/.01940) |
| Constellation v6 | 1/–/.01639 | 3/–/.01349 | 9 → 1 | 8 vector-only; top: request to get an X thread (`280672df`, –/4/.02031) |
| Latest Zig / makeDirAbsolute | 2/–/.01613 | 1/–/.01393 | 12 → 1 | 11 vector-only; top: unrelated CLI prompt discussion (`d62131ec`, –/2/.02097) |

The main cause was the vector weight, not the assistant multiplier. Neither
expected row made the vector list in five of six probes. With the old weight,
a same-role vector-only hit as low as rank 19 could outrank lexical rank 1:
`1.3 / 79 > 1 / 61`. RRF also discarded the strength of lexical evidence:
Codex's top lexical hit had a BM25 magnitude of 27.28 versus 17.13 for the
next hit, but that gap counted only as one rank. The role multiplier affected
Zig's addressable pointer (the lexical #1 reply scored below its #2 user
turn), not the vector-only crowding. MadeWell was already lexical rank 10
for the user row; its exchange placed 20th even before the 16-turn cap.

### Independent trials

All variants start from the original ranker; no boosts were stacked.

| Variant | Overall @10 / @20 | Exact MRR | Voice / paraphrase / old @20 |
|---|---:|---:|---:|
| Equal RRF weights (1.0 / 1.0) | 21 / 21 | 0.667 | 6 / 4 / 5 |
| Strong lexical boost: top-3 phrase overlap (≥5 words and ≥half the query), or lexical #1 with ≥25% BM25 lead | 13 / 16 | 0.532 | 6 / 2 / 3 |
| Scale the original vector term by nonnegative cosine | 16 / 20 | 0.353 | 6 / 3 / 5 |

Kept equal weights: it beat the lexical boost on every acceptance metric and
needed neither thresholds nor extra work on the hot path. Equal scores retain
lexical-first order; matches from both branches still get credit for both.
`src/turn.test.ts` checks that a verbatim turn wins over a top vector-only
match, with the vector hit still present. The scoped turn tests passed on
Bun 1.3.14 and Node 25.9.0 (19 each).

Six eval invocations: one SQLite snapshot startup failure before any query
(the snapshot needed a non-WAL journal mode for read-only opening), then five
completed runs (baseline, three trials, final). **0/5 completed runs** had a
query-embedding timeout (0/120 probes; none affected). The six separate
exact-probe diagnostic queries also completed. The fresh Pi session's live
shadow turn did time out at 3 s; it was not an eval probe.
