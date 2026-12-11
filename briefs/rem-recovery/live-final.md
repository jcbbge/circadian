# Circadian live recovery receipt — 2026-11-05

## Deployments and tests
- Mac Circadian 9074a49; Hive contains corresponding cherry-picks (independently compare owned files, not entire repositories; Hive retains unrelated MW_WORKER gate).
- Dotfiles GPU launcher310eded, running Python PID36816 with original host/port/cache TTL300s.
- Final full suite:1008 pass,91 skip,0fail. Parent /tmp/circadian-health-final.26g4kA/bun-test.log; independent reviewer /tmp/circ-doctor-review.jwnGmG/bun-test.log.
- Mac nightly stays03:00 local, Hive05:00 America/Chicago. No new recurring work installed.

## Four historical failed drafts, real replay
All four originally had no episode. Sequential replay after deployment yielded exit0, hasEpisode:true, queued:false:
1. 61744665-df31-493a-81db-b2a7c4737ef2 —21s; original busy failure.
2. rollout-2026-11-04T01-06-43-01a1a418-140b-7861-96fb-4d4687224523 —15s; original6000-token truncation.
3. rollout-2026-11-04T02-24-55-01a1a45f-abfb-7250-8ec2-ecd35bed996d —21s; original malformed output.
4. rollout-2026-11-04T06-18-33-01a1a535-9222-7432-8d1b-a28e488c4463 —21s; original malformed output.
Raw Hive worker log: /home/jrg/circadian/logs/recovery-replays.log. Membership can be independently read through hasEpisodeForSession from src/sleep.ts with CIRCADIAN_HOME=/home/jrg/circadian.

## Full existing nightly service
Manually triggered existing circadian-rem.service (no schedule changes), started03:47:28Z, finished04:50:37Z.
- Baseline289 undigested episodes after the four replays.
- Harvest found28 sessions:26 written/already written;2 initially truncated and queued. Later sleep drain recovered those2. Both pending and dead-letter queues ended0.
- Full REM absorbed317 episodes; attempted317,held-aside0,deferred0.435 candidate memories rejected by existing shape/quote validation. Rejection is a guardrail, not zero-loss ingestion.
- Propagation succeeded:50/52 addressed items, bounded requests; greeting and memory commit succeeded.
- Memory commit d5352b4:196 new atoms,856 bumps,5 distilled (as reported in commit/event metadata).
- Remaining episode backlog0. Queue/dead sessions0.
- Phase exit results: harvest1, REM0, doctor0. Overall service exit1 intentionally preserves initial harvest failure; **not a clean exit0 run**. Both initially failed drafts were nevertheless recovered and downstream phases completed. Failure was not hidden/reset.
- Health:10 OK,5 IDLE,2 WARN,0 FAIL. Warnings are existing worldview redundancy and semantic stutter; no validation weakened or memory deleted to hide them.
- Live doctor correction9074a49 now reports absorbed317/backlog0 instead of stale earlier absorbed5. /home/jrg/circadian/logs/recovery-doctor-final.json has healthy:true.
Authoritative evidence: Hive logs/circadian.events.jsonl, logs/nightly-consolidation.log, systemctl --user show circadian-rem.service.

## Natural GPU eviction after the full workload
- Full-workload footprint31GB before idle; cache1,TTL300s.
- A one-shot event-driven file observation (kqueue, no polling or new service) saw the production TTL log at2026-11-05T04:59:57.260108Z: `Evicted expired model from cache (TTL=300s)`.
- Immediate footprint sample at the log edge still showed30GB because eviction logging precedes cleanup. Cache was already0; this early sample is retained, not hidden.
- Settled sample at05:00:17Z: footprint720MB, no established10240 connections. Same PID36816, no restart or manual cache-clear between full workload and natural expiry.
- This closes the natural-TTL gate beyond earlier explicit-production eviction18GB→551MB. Original bug reproduction and code/tests are in gpu-evidence.md.

## Residual limitations, not claimed away
- Model drafting can still produce invalid/truncated output; failures are retained for bounded recovery, not accepted as valid or retried without limit.
- Installed nightly run remains exit1 for its recovered initial failures by design. Future individual runs are not promised failure-free.
- Two non-failing memory redundancy warnings remain; private memory was not edited merely to force green.
- Whole backlog episode bodies remain resident in the Bun process; GPU request admission is bounded independently.
- SurrealDB report is research only, not an adopted database or measured performance improvement.
