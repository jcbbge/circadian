# 05 — Design: "what's the latest on X", not "which row matches"

> Mode: DESIGN ONLY. No code, no schema changes, no new data sources. Can run any time after 03b;
> best after 04 so it can use the readout. New Pi session on m5pi.dev.

## 1. Objective
Turn recall answers "which stored turn best matches this message". The operator wants "what is the
latest true thing about this topic", wherever it came from. Write the design for a layer that gives
that answer from the sources circadian already has on M5, and say what it would take to build.

## 2. Why (operator, 2026-12-04)
From Vitoria Lima, "Memory and Dreams" (X, 2025-11-25), which the operator endorsed: if Salesforce says a
deal is fine but a colleague's call says it is in danger, the CRM row is stale and the call is the
truth. "When you ask about a deal, you do not care what one specific row says. You care about: what is
the latest on this deal?" A context system harmonizes signal from all sources into ground truth.

The same failure in our own data, this week: "how many turns still need embeddings?" has three
well-matching answers in `turns.db`: **~60,400** (first estimate, wrong), **12,029** (correction) and
**0 left, 11,894 done** (brief 03's commit `43bd794` and `logs/embed-backfill-20261203.jsonl`). Only
the last is true. Today's ranker has no reason to prefer it.

## 3. Sources in scope (already on M5, already authorized)
| Kind | Source | Role |
|---|---|---|
| Talk | Pi / Claude Code / Claptrap turns in `turns.db`, M5 replies | Newest, informal, often wrong-then-corrected |
| Record | `git log` in `~/circadian` and other repos, Rivet tasks, brief files, `docs/*.md` | What was actually done |
| Distilled | circadian ledger / SELF.md / sleep pass (`supersede` exists, has never emitted a `contradiction`) | Existing consolidation |

**Out of scope:** Slack, email, meetings, Safari/X/Perplexity/Grok/TikTok or any outside source. That
overlaps the backlog-ingestion proposal M5 deferred on 2026-12-03; it needs the operator's explicit
reauthorization (destination, data handling, priority) routed through M5. The design may name where
such sources *would* plug in, nothing more.

## 4. Questions the design must answer
1. **Topic.** What is a "topic" here (entity, open question, task id, file)? How is it detected from a
   message, and how are turns from different sources tied to the same topic?
2. **Claims and supersession.** How is a claim pulled from a turn ("12,029 turns need vectors")? When
   does a later claim supersede an earlier one versus merely add to it? What makes a record (commit,
   task done) outrank talk about it?
3. **Where it runs.** Per turn (latency budget: the whole recall is ~0.5–1 s today), in graze, or in
   the sleep pass? Recommend one, with the cost.
4. **Packet shape.** Newest-first, each passage labeled with date + source kind (talk / record /
   distilled) + id the agent can `memory_expand` to. How superseded passages are shown (dropped, or
   kept and marked).
5. **Measurement.** How 04's "latest-on" probes (see 04 §3.7) become the acceptance test for a build.
6. **What it is not.** Not a second ledger, not a fine-tune, not a new store if the sleep pass can own it.

## 5. Constraints
- Read anything; write only the design doc. Do not touch wake/graze/sleep, the ledger, SELF.md or the hook.
- Say UNKNOWN where you're guessing. Cite file:line for every claim about existing code.

## 6. Acceptance
- `docs/LATEST-ON-DESIGN.md` committed in `~/circadian` ("Brief 05: design …"), not pushed.
- Ends with: a recommended first build slice (≤1 session), its acceptance numbers, and open
  questions for the operator.
- Final report: the recommendation in five lines, and cleanup proof per README rules.
