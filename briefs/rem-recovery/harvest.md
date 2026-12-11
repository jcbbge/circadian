Repair Circadian harvest failure paths in your isolated worktree. Do NOT use emojis anywhere.
PURPOSE: Individual transient or malformed model results must not strand harvested sessions or repeatedly burn large model requests.
INTENT: Diagnose and repair the four observed harvest failure paths without weakening memory validation.
NOW: Inspect real failure records and harvest/sleep/LLM contracts, implement smallest evidence-backed correction and real regression tests; deliver commit for parent integration.
LATER: Parent owns live replay and full nightly drain after integration; do not compete for the live model.
SOURCES: On Hive 2026-11-04 11:00–12:33 UTC, logs/circadian.events.jsonl records sleep llm-draft failures: 11:00:40 timeout/busy, 11:21:03 truncated at max_tokens 6000, 11:38:31 and 12:25:14 malformed episodes (2253 and 2285 chars). Nightly log summary: 231 drafted/already-written, 4 failed. Parent read these this session; reacquire source as needed.
TEARDOWN: none

## Pre-Verified Facts
- Your cwd /Users/jrg/circadian/.worktrees/recovery-harvest at 98f6a93.
- src/harvest.ts calls draftSessionEpisode with queueOnFailure:false and exits 1 on any failures.
- src/nightly.ts now runs all three phases preserving aggregate failure; deployed Mac 98f6a93 and Hive 9ab9b98.
- Current full-suite baseline: 997 pass, 91 skip, 0 fail; bun test, no dependency install.
- Read-only Hive access: ssh -o ClearAllForwardings=yes hive-tunnel; project /home/jrg/circadian. ClearAllForwardings avoids trying to recreate the active tunnel.

## Parallel Work Notice
Parent owns installed MLX files, rem-popmem/nightly orchestration, rollout and live tests. Reviewer independently reviews. Research worker owns only a research doc. Your write partition: src/harvest.ts, src/harvest.test.ts, src/sleep.ts, src/sleep.test.ts, and src/llm.ts / src/llm.test.ts ONLY if root cause requires them. If another file is necessary ask parent before editing. Never alter live source, private mind, schedules or installed services. No live model requests without parent's explicit coordination.

## Tasks / done-when
1. Read project contracts, failures and recovery semantics. Decide why retry/queue/truncation/malformed paths failed; unknowns remain explicit.
2. Preserve failed transcript handles for retry without permanent loss; avoid unbounded retries or raising token limits blindly. Keep shape and quote validation intact. Do not mark failures successful.
3. Add regression tests using real temp files/processes and existing test patterns, no mocked modules or fake passing gates. Run targeted and full bun test with isolated CIRCADIAN_HOME and live opt-in unset.
4. Commit owned changes. Report exact failed session identifiers and a safe bounded replay command for parent, including what each validation proves.

## Fleet comms / Report back
WORK=/Users/jrg/circadian/briefs/rem-recovery/work, WORK_RUNTIME=none. Claim harvest-reliability using fresh worker-born WORK_TOKEN, preserved across shells. hdx nq answers; reports through hdx touch/done stdin DID / UNMET; notify parent 01a1a8ba via intercom once durable. Include commit, all changed files, tests, root cause, measured vs unproven. No operator questions or sibling messages. Scope fence: worktree above, Hive read-only. Commit authority required for your paths only.

Before you begin, answer these three:
1. Do you understand the intent and purpose?
2. What questions do you have?
3. What details are ambiguous?
