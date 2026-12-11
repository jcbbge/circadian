#!/usr/bin/env bun
// Circadian WAKE — SessionStart hook. See mind/MIND-SPEC.md (Law 7: file
// reads for memory; optional supplemental inbox fetching is bounded to one second). Every
// decision point now writes a context-bound event to the obs ledger
// (logs/circadian.events.jsonl) so a cold reader can see exactly what
// happened — no silent skips, no swallowed catches.
//
// Migration onto obs (mirror sleep.ts @ d21e47c): each mind-file read is
// attempted independently; a missing file is a degraded event with cause +
// next_action, not a silent skip. Staleness (>48h) and OVER-CAP (>15k tokens)
// are also degraded events. The injection is ALWAYS delivered (Law 7) — the
// events are telemetry, they never block the session.

import { appendFileSync, readFileSync } from "node:fs";
import { refreshStatusline } from "./statusline-refresh.ts";
import { checkout } from "./checkout.ts";
import { logInvocation } from "./invocation-ledger.ts";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { spawn } from "node:child_process";
import { ok, degraded, emit, correlation } from "./obs.ts";
import { isFirstWakeToday, renderDailyReading, loadScoreboardFile, appendDailyReadingEntry } from "./scorecard.ts";
import { loadIndex, retrieveForWake } from "./relindex.ts";
import { computeVerdictStreak } from "./status.ts";
import { resolveScope, recallScope, scopeNowPath } from "./scopes.ts";
import { whileAway } from "./away.ts";
import { fetchHive, hiveTransfer } from "./mind-transfer.ts";
import { readExtensions } from "./extensions.ts";
import { viewsInstructions, checksInstructions } from "./views-usage.ts";
import {
  operatorWake,
  CAP_TOKENS,
  STALE_MS,
  extractLastSleep,
  classifyFleetTier,
  buildPayload,
  HOOK_OUTPUT_LIMIT,
  WAKE_PARTS,
  type FleetTier,
} from "./wake-payload.ts";
import { readInbox, prepareInbox, acknowledgeInbox, INBOX_UNAVAILABLE, CHECKPOINT_UNAVAILABLE, type InboxDelivery, type InboxRead } from "./inbox.ts";
import { SPOOL_SKEW_MS, outputForSlot, pruneSpool, spoolDir, spoolPath, waitForSpool, writeSpool } from "./wake-parts.ts";

// Path resolution (single-source, distributable): CIRCADIAN_HOME overrides;
// otherwise ~/circadian. The mind data lives at $CIRCADIAN_HOME/mind. This is
// the only machine-specific knob — everything else is relative to it, so the
// same code runs as the author's install and as any user's scaffolded copy.
const CIRCADIAN_HOME = process.env.CIRCADIAN_HOME || join(homedir(), "circadian");
const MIND = join(CIRCADIAN_HOME, "mind");

async function readStdin(): Promise<string> {
  // WAKE reads no mind content from stdin (file reads only, per Law 7) but
  // must drain it so the harness never sees a broken pipe. Session metadata
  // identifies the hook, session, and cwd; it supplies no memory content.
  try {
    return await new Response(Bun.stdin.stream()).text();
  } catch {
    return ""; // tolerated — stdin drain must never break the hook
  }
}

/** The Claude Code SessionStart event on stdin, or null (pi spawns wake with
 * no stdin; a manual run may pass nothing). Only a Claude Code hook output is
 * capped, so only then is the wake cut into parts (circ-29). */
function sessionStartEvent(raw: string): { session_id?: string; cwd?: string } | null {
  try {
    const event = JSON.parse(raw);
    return event && typeof event === "object" && event.hook_event_name === "SessionStart" ? event : null;
  } catch {
    return null;
  }
}

const SPOOL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Bounded wait for part 1, inside install.sh's 10s hook timeout.
const PART_WAIT_MS = Number(process.env.CIRCADIAN_WAKE_PART_WAIT_MS) || 8000;

/** Completion of stdout, rather than queueing a write, is the delivery boundary. */
function writeOutput(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => { process.stdout.off("error", onError); reject(error); };
    process.stdout.once("error", onError);
    process.stdout.write(text, error => {
      if (error) { reject(error); return; }
      process.stdout.off("error", onError);
      resolve();
    });
  });
}

async function deliverOutput(out: string, delivery: InboxDelivery | undefined, part: number): Promise<boolean> {
  try { await writeOutput(out + "\n"); } catch { return false; }
  if (delivery?.candidates.some(candidate => candidate.parts.includes(part)) && process.env.MW_WORKER !== "1" && process.env.CIRCADIAN_INTERNAL !== "1" && process.env.CIRCADIAN_INBOX_SKIP !== "1" && process.env.CIRCADIAN_INBOX_URL) {
    try { acknowledgeInbox(CIRCADIAN_HOME, delivery, part); }
    catch {
      try { await writeOutput(CHECKPOINT_UNAVAILABLE + "\n"); } catch {}
      try {
        degraded({ process: "wake", phase: "inbox-checkpoint", summary: "inbox checkpoint unavailable; shown notes may repeat",
          context: { part }, cause: "receipt or cursor persistence failed", next_action: "check private inbox state permissions" });
      } catch {}
    }
  }
  return true;
}

/** `wake.ts --part k` (k >= 2): print part k of this session's wake, as
 * part 1 published it. Composes nothing; records delivery only after its own stdout completes. */
async function runPart(k: number): Promise<void> {
  const started = Date.now();
  const raw = await readStdin();
  if (process.env.CIRCADIAN_INTERNAL === "1") process.exit(0);
  const event = sessionStartEvent(raw);
  // Parts exist only to carry a Claude Code wake past its hook-output cap;
  // any other caller gets the whole wake from `wake.ts` itself.
  if (!event) process.exit(0);
  const path = spoolPath(CIRCADIAN_HOME, event.session_id || "");
  const spool = await waitForSpool(path, started - SPOOL_SKEW_MS, PART_WAIT_MS);
  if (!spool) {
    degraded({
      process: "wake", phase: "part", correlation_id: correlation("wake"),
      summary: `wake part ${k} found no spool from part 1 within ${PART_WAIT_MS}ms — part not delivered`,
      context: { part: k, spool: path, wait_ms: PART_WAIT_MS },
      cause: "wake.ts (part 1) did not publish this session's spool in time (it failed, exited early, or is slow)",
      next_action: "inspect logs/circadian.events.jsonl for this session's wake events; the full wake is in the spool once part 1 writes it",
    });
    process.exit(0);
  }
  const out = outputForSlot(spool.outputs, k, WAKE_PARTS);
  if (out) await deliverOutput(out, spool.inbox, k);
  process.exit(0);
}

/** Detect this session's tier (or null for operator/unstamped sessions).
 * The tier is a DATA fact about the session and has exactly one consumer: how
 * MUCH memory the session needs (buildPayload's `slim` — executor tiers get the
 * DOCTRINE-only slice, wake-slim 2026-08-11). It decides no behavior. Wake
 * injects memory; the greeting ritual belongs to the role that greets and
 * lives in the concierge profile (session-lifecycle law 1: adapters inject
 * data, never behavior) — which is why there is no longer a greeting mandate
 * here to suppress per role.
 *
 * The tier source is a plain environment variable (CIRCADIAN_ROLE) that any
 * harness may stamp. No external system is consulted: no binary, no socket. */
function detectFleetTier(): { tier: FleetTier | null; reason: string } {
  const envRole = process.env.CIRCADIAN_ROLE || "";
  const envTier = classifyFleetTier(envRole);
  if (envTier) {
    return { tier: envTier, reason: `CIRCADIAN_ROLE=${envRole}` };
  }
  return { tier: null, reason: "unstamped-or-operator" };
}

async function runHook(): Promise<void> {
  const corr = correlation("wake");
  const hookEvent = sessionStartEvent(await readStdin());
  const sessionCwd = typeof hookEvent?.cwd === "string" && isAbsolute(hookEvent.cwd) ? hookEvent.cwd : process.cwd();

  // Claude sessions spawned BY the metabolism itself (sleep/REM drafting set
  // CIRCADIAN_INTERNAL=1) must not receive the injection: the mind payload
  // would contaminate their strict-format outputs, and they are not wakes.
  if (process.env.CIRCADIAN_INTERNAL === "1") process.exit(0);
  const upstream = hiveTransfer(MIND);
  if (upstream) {
    const fetched = await fetchHive(MIND, upstream);
    const event = { process: "wake" as const, phase: "mind-transfer", correlation_id: corr,
      summary: fetched ? "hive transfer ref fetched; wake renders the local mind" : "hive transfer unavailable; wake uses the last local mind",
      context: { fetched } };
    try {
      if (fetched) ok(event);
      else degraded({ ...event, cause: "fetch failed or timed out", next_action: "check the configured Circadian hive transfer URL and SSH reachability" });
    } catch { /* telemetry may not withhold the local wake */ }
  }
  const tier = detectFleetTier();
  const leanOperator = !tier.tier;
  const scope = resolveScope(MIND, sessionCwd);

  // Read each mind file independently — a missing file is a context-bound
  // event, not a silent skip (Law 7: wake still delivers, but the gap is
  // visible). Previously all four reads lived in one try/catch: a single
  // missing file swallowed the entire injection silently.
  const fileSpecs = leanOperator ? [
    ["LETTER.md", join(MIND, "LETTER.md")],
    ["NOW.md", join(MIND, scopeNowPath(scope))],
    ["USER.md", join(MIND, "USER.md")],
    ["SELF.md", join(MIND, "SELF.md")], // scoreboard size only; never injected
  ] : [
    ["CONSTITUTION.md", join(MIND, "CONSTITUTION.md")],
    ["CONSTITUTION-JOSH.md", join(MIND, "CONSTITUTION-JOSH.md")],
    ["SELF.md", join(MIND, "SELF.md")],
    ["USER.md", join(MIND, "USER.md")],
    ["NOW.md", join(MIND, "NOW.md")],
    ["greeting.md", join(MIND, "greeting.md")],
  ] as const;

  const files: Record<string, string> = {};
  const missing: string[] = [];
  for (const [name, p] of fileSpecs) {
    try {
      files[name] = readFileSync(p, "utf8");
    } catch {
      missing.push(name);
      files[name] = "";
    }
  }

  // The committed ref is the handoff; checkout folds its ledger and renders
  // SELF without writing to mind/. For an unpublished working tree (or a
  // legacy mind whose committed SELF is not yet a fold), keep the old file
  // reads: wake must not discard in-flight work or withhold the injection.
  if (!leanOperator) try {
    const restored = checkout(MIND);
    if (!missing.includes("SELF.md") && !missing.includes("NOW.md") &&
        files["SELF.md"] === restored.self && files["NOW.md"] === restored.now) {
      files["SELF.md"] = restored.self;
      files["NOW.md"] = restored.now;
    }
  } catch (e) {
    degraded({
      process: "wake", phase: "checkout", correlation_id: corr,
      summary: "committed ref unavailable; wake uses mind files directly",
      context: { mind_dir: MIND }, cause: (e as Error).message,
      next_action: "verify mind is a git repo with a valid beliefs ledger; run bun src/checkout.ts --ref HEAD",
    });
  }

  if (missing.length > 0) {
    degraded({
      process: "wake",
      phase: "read-mind",
      correlation_id: corr,
      summary: `missing mind file(s): ${missing.join(", ")} — injection delivered with empty content for those files`,
      context: { missing_files: missing, mind_dir: MIND },
      cause: `could not read ${missing.join(", ")} from ${MIND} (file missing or unreadable)`,
      next_action:
        "verify the mind repo exists and is populated — run install.sh or check that mind/ files are present",
    });
  }

  // b07: session-anchored evidence slice. Law 7 to the letter — file reads
  // only (loadIndex reads mind/index/*.json; retrieveForWake never touches the
  // network), and any failure here degrades to today's exact behavior
  // (worldview-only) without ever withholding the injection. The slice renders
  // INSIDE the existing 15k cap: it is part of `body`, so buildPayload's own
  // OVER-CAP accounting already covers it. Budget ≤ 2000 tokens (brief §4).
  let evidence = "";
  if (!leanOperator) try {
    const loaded = loadIndex(MIND);
    const source = process.env.CIRCADIAN_WAKE_SOURCE;
    // budget halved 2000 -> 1000 (2026-08-09 stitch audit): the worldview +
    // constitutions carry the identity load; evidence is a garnish, not a meal.
    const slice = retrieveForWake(loaded, sessionCwd, { source, k: 5, budgetTokens: 1000 });
    evidence = slice.block;
    if (slice.reason === "injected") {
      ok({
        process: "wake", phase: "session-evidence", correlation_id: corr,
        summary: `injected ${slice.units.length} session-relevant unit(s) from ${slice.anchors.chain.join("+")}`,
        context: {
          anchors: slice.anchors.chain,
          known_entities: slice.anchors.knownEntities,
          units: slice.units.map((u) => ({ id: u.id, score: u.score })),
          evidence_tokens: Math.ceil(slice.block.length / 4),
          index_age_ms: slice.ageMs,
        },
      });
    } else if (slice.reason === "no-index") {
      // Not degraded on a fresh install (the index may simply not exist yet);
      // an idle event keeps it legible without crying wolf (zoom's pattern).
      ok({
        process: "wake", phase: "session-evidence", correlation_id: corr,
        summary: "no relational index on disk — worldview-only (today's behavior)",
        context: { reason: slice.reason, index_dir: join(MIND, "index"), next_action: "run `bun src/relindex.ts --reindex` (also runs each REM)" },
      });
    } else if (slice.reason === "stale-index") {
      degraded({
        process: "wake", phase: "session-evidence", correlation_id: corr,
        summary: "relational index is stale (>48h) — worldview-only",
        context: { reason: slice.reason, index_age_ms: slice.ageMs },
        cause: "mind/index was built more than 48h ago",
        next_action: "run `bun src/relindex.ts --reindex` or let the next REM refresh it",
      });
    } else {
      // no-anchors | no-relevant-units: a legitimate worldview-only wake
      // (unrelated cwd, or anchors that light no known entity). Not a fault.
      ok({
        process: "wake", phase: "session-evidence", correlation_id: corr,
        summary: `worldview-only — ${slice.reason} (${slice.anchors.chain.join("+") || "no anchors"})`,
        context: { reason: slice.reason, anchors: slice.anchors.chain, known_entities: slice.anchors.knownEntities, cwd: sessionCwd },
      });
    }
  } catch (e) {
    degraded({
      process: "wake", phase: "session-evidence", correlation_id: corr,
      summary: "session-evidence slice threw; wake proceeds worldview-only",
      context: {},
      cause: (e as Error).message,
      next_action: "inspect logs/circadian.events.jsonl for this event; reproduce with `bun src/relindex.ts --query <cwd>`",
    });
    evidence = "";
  }

  // KILL-SWITCH check (R7): computed from the scoreboard, best-effort. Any
  // failure here degrades to a normal full wake (Law 7 — never withhold the
  // injection because an instrument misfired).
  let killSwitch = false;
  try {
    const streak = computeVerdictStreak(loadScoreboardFile(join(MIND, "scoreboard.jsonl")));
    killSwitch = streak.killSwitch;
  } catch {
    killSwitch = false;
  }
  if (killSwitch) {
    degraded({
      process: "wake",
      phase: "kill-switch",
      correlation_id: corr,
      summary: "kill switch active (R7) — SELF/USER/greeting withheld this wake; constitution + NOW injected",
      context: { fail_safe: "constitution+now" },
      cause: "7+ consecutive zero-credit scored greeting windows (weighted)",
      next_action: "human decision: decommission or repair the memory fitness loop; wake stays in fail-safe until the streak clears",
    });
  }

  // Executor tiers (3-AGNT/4-SAGT) get the slim payload: constitution(s) +
  // DOCTRINE-only SELF slice + NOW + brief-relevant evidence, USER dropped
  // (wake-slim, 2026-08-11). Orchestrator tiers (1-CORD/2-ORCH) and operator
  // sessions keep the full worldview. Kill-switch fail-safe takes precedence
  // (SELF/USER already withheld there), so slim is a no-op under kill switch.
  const slim = tier.tier === "AGNT" || tier.tier === "SAGT";

  if (tier.tier) {
    ok({
      process: "wake",
      phase: "role-tier",
      correlation_id: corr,
      summary: `role tier detected: ${tier.tier} (${tier.reason})${slim ? " — slim payload (executor tier)" : ""}`,
      context: { reason: tier.reason, tier: tier.tier, slim },
    });
  }

  // Enabled-tool guidance is a harness contract, not memory. Both wake shapes
  // carry it; an operator wake without it silently disables the views/checks
  // doors even though the extension is configured ON.
  const capabilities = (() => {
    const state = readExtensions(CIRCADIAN_HOME);
    return [state.views ? viewsInstructions(scope) : "", state.checks ? checksInstructions(state.views) : ""]
      .filter(Boolean).join("\n\n") || undefined;
  })();

  const view = leanOperator ? undefined : recallScope(MIND, scope, { slim, evidenceTokens: slim ? 0 : Math.ceil(evidence.length / 4) });
  const scopedNow = view?.now || (leanOperator || scope === "global" ? files["NOW.md"] : "");
  const payload = leanOperator ? operatorWake(files["LETTER.md"], scope, scopedNow, files["USER.md"], capabilities) : buildPayload({
    scope, here: view?.here, elsewhere: view?.elsewhere,
    capabilities,
    away: whileAway(CIRCADIAN_HOME, scope, Date.now(), process.env.CIRCADIAN_SESSION || "", process.env.CIRCADIAN_LANE || ""),
    self: "", // scope-specific atom origins live in <mind:here>; global has no local beliefs
    user: files["USER.md"],
    now: scopedNow,
    greeting: scopedNow.match(/## Flight plan\s*\n+([^\n]+)/i)?.[1] || scopedNow.match(/## Arc\s*\n+([^\n]+)/i)?.[1] || "",
    evidence: scope === "global" || slim ? "" : evidence,
    portfolio: "", // global register uses only receipted 48h footnotes, not the 7-day portfolio
    constitution: files["CONSTITUTION.md"],
    constitutionJosh: files["CONSTITUTION-JOSH.md"],
    killSwitch,
    slim,
  });

  const payloadTokens = Math.ceil(payload.length / 4);
  const selfTokens = Math.ceil(files["SELF.md"].length / 4);

  // Staleness check (>48h on NOW.md "Last sleep" timestamp). The staleness
  // warning is already prepended to the greeting in buildPayload; this event
  // makes it observable in the ledger so doctor can flag it.
  const lastSleepRaw = extractLastSleep(scopedNow);
  const lastSleepDate = lastSleepRaw ? new Date(lastSleepRaw) : null;
  const isValidDate = lastSleepDate instanceof Date && !isNaN(lastSleepDate.getTime());
  const isStale = isValidDate ? Date.now() - lastSleepDate!.getTime() > STALE_MS : true;

  if (scope !== "global" && isStale) {
    degraded({
      process: "wake",
      phase: "staleness-check",
      correlation_id: corr,
      summary: "NOW.md last-sleep timestamp is stale or missing — greeting carries a staleness warning",
      context: { last_sleep: lastSleepRaw ?? null, stale_ms: STALE_MS, is_stale: true },
      cause: isValidDate
        ? `last sleep was ${lastSleepRaw} — more than 48h ago`
        : "no parseable 'Last sleep' timestamp in NOW.md — treating as stale",
      next_action:
        "run a session (SLEEP writes a fresh timestamp at SessionEnd) or manually update NOW.md Last sleep",
    });
  }

  // OVER-CAP check (payload > 15k tokens). The OVER-CAP line is already in
  // the payload; this event makes it observable in the ledger.
  if (payloadTokens > CAP_TOKENS) {
    degraded({
      process: "wake",
      phase: "payload-cap",
      correlation_id: corr,
      summary: `wake injection payload ${payloadTokens} tokens exceeds ${CAP_TOKENS}-token hard cap — OVER-CAP line emitted in payload`,
      context: {
        payload_tokens: payloadTokens,
        cap_tokens: CAP_TOKENS,
        over_by: payloadTokens - CAP_TOKENS,
        self_tokens: selfTokens,
      },
      cause: "assembled injection payload exceeds the 15k-token hard cap (MIND-SPEC Law 4)",
      next_action:
        "compost mind content (run rem or manually trim SELF.md/USER.md/NOW.md) to bring the payload under 15k tokens",
    });
  }

  // THE DAILY READING (popmem WS-0, docs/POPULATION-MEMORY.md §17): a 3-line
  // scorecard after the greeting, but ONLY on the first wake of a new
  // calendar day. Detected here — BEFORE this run appends its own wake
  // event below — or every morning's first wake would see its own arrival
  // on the scoreboard and conclude the day already had one. Best-effort:
  // any failure here must never withhold the wake injection (Law 7).
  let finalPayload = payload;
  try {
    const scoreboard = loadScoreboardFile(join(MIND, "scoreboard.jsonl"));
    const today = new Date().toISOString().slice(0, 10);
    if (isFirstWakeToday(scoreboard, today)) {
      const nowIso = new Date().toISOString();
      const scorecard = renderDailyReading({ circadianHome: CIRCADIAN_HOME, scoreboard, today, nowIso });
      finalPayload = payload + "\n\n" + scorecard.lines.join("\n");
      appendDailyReadingEntry(CIRCADIAN_HOME, scorecard.entry);
      ok({
        process: "wake",
        phase: "daily-reading",
        correlation_id: corr,
        summary: "Daily Reading scorecard emitted (first wake of the day)",
        context: { day: scorecard.entry.day, lines: scorecard.lines },
      });
    }
  } catch (e) {
    degraded({
      process: "wake",
      phase: "daily-reading",
      correlation_id: corr,
      summary: "Daily Reading scorecard failed; wake injection proceeds without it",
      context: {},
      cause: (e as Error).message,
      next_action: "inspect logs/circadian.events.jsonl for this event; the scorecard retries at the next first-wake-of-day",
    });
  }

  // Claude Code caps each hook output at HOOK_OUTPUT_LIMIT characters and
  // shows only a 2KB preview of anything larger (circ-29), so a Claude Code
  // wake is cut into ordered parts: this process prints part 1 (the scoped
  // sections) and publishes every part to the spool for the `--part k` slots.
  // Everyone else (pi, a manual run) gets the whole payload in one piece.
  const memoryPayload = finalPayload;
  let inbox: InboxRead;
  try { inbox = await readInbox(CIRCADIAN_HOME); }
  catch { inbox = { notice: INBOX_UNAVAILABLE, reason: "preparation", duration: 0 }; }
  const inboxSpool = hookEvent ? spoolPath(CIRCADIAN_HOME, hookEvent.session_id || "") : undefined;
  let prepared: ReturnType<typeof prepareInbox>;
  try { prepared = prepareInbox(inbox, memoryPayload, inboxSpool, leanOperator); }
  catch { prepared = prepareInbox({ notice: INBOX_UNAVAILABLE, reason: "layout", duration: 0 }, memoryPayload, inboxSpool, leanOperator); }
  let delivery = prepared.delivery;
  finalPayload = prepared.payload;
  let outputs = prepared.outputs;
  try {
    if (inbox.reason !== "disabled") {
      const event = { process: "wake" as const, phase: "inbox", correlation_id: corr,
        summary: inbox.notice ? "inbox unavailable; memory continues" : "inbox snapshot prepared",
        context: { reason: inbox.reason, unread: inbox.notes?.length ?? 0, selected: delivery?.candidates.filter(c => c.cursor.delivered.length > 0 || c.cursor.offset !== inbox.cursor?.offset).length ?? 0, duration_ms: inbox.duration } };
      if (inbox.notice) degraded({ ...event, cause: inbox.reason, next_action: "check inbox configuration and Rivet availability" });
      else ok(event);
    }
  } catch {}
  if (hookEvent) {
    const spool = inboxSpool!;
    try {
      pruneSpool(spoolDir(CIRCADIAN_HOME), SPOOL_MAX_AGE_MS);
      writeSpool(spool, outputs, Date.now(), scope, delivery);
    } catch (e) {
      // No spool, no parts 2..n: print the whole payload instead. Claude Code
      // then keeps all of it in its own saved file behind a preview that
      // opens with the scoped sections — degraded, but nothing dropped.
      degraded({
        process: "wake", phase: "parts", correlation_id: corr,
        summary: `could not publish the wake spool — whole payload printed as one over-cap output (${outputs.length} parts needed)`,
        context: { spool, parts: outputs.length },
        cause: (e as Error).message,
        next_action: `verify ${spoolDir(CIRCADIAN_HOME)} is writable`,
      });
      if (inbox.cursor || inbox.notice) finalPayload = leanOperator
        ? memoryPayload + "\n\n" + INBOX_UNAVAILABLE
        : INBOX_UNAVAILABLE + "\n\n" + memoryPayload;
      delivery = undefined;
      outputs = [finalPayload];
    }
    if (outputs.length > WAKE_PARTS) {
      degraded({
        process: "wake", phase: "parts", correlation_id: corr,
        summary: `wake needs ${outputs.length} parts but ${WAKE_PARTS} hook slots exist — the last slot exceeds the ${HOOK_OUTPUT_LIMIT}-character hook cap and arrives as a preview`,
        context: { parts: outputs.length, slots: WAKE_PARTS, payload_tokens: payloadTokens, spool },
        cause: "the wake payload outgrew the hook slots (it is also over CAP_TOKENS if this fires)",
        next_action: "compost mind content (run rem or trim USER.md/NOW.md) until the payload is back under the cap",
      });
    }
  }

  // Deliver the injection. Law 7: wake must always deliver, even when degraded.
  if (!await deliverOutput(outputForSlot(outputs, 1, WAKE_PARTS), delivery, 1)) return;

  // A fetch-only wake leaves the mind untouched; its wake event is recorded
  // in logs/ below instead of appending to the tracked scoreboard.
  try {
    const event = {
      ts: new Date().toISOString(),
      type: "wake",
      scope,
      lane: process.env.CIRCADIAN_LANE || "",
      worldview_tokens: selfTokens,
    };
    if (!upstream) appendFileSync(join(MIND, "scoreboard.jsonl"), JSON.stringify(event) + "\n");
  } catch {
    // scoreboard append failure must never withhold the injection above
  }

  // OK event with vitals as context — success is as legible as failure.
  ok({
    process: "wake",
    phase: "inject",
    correlation_id: corr,
    summary: "wake injection delivered to session",
    context: {
      payload_tokens: payloadTokens,
      cap_tokens: CAP_TOKENS,
      worldview_tokens: selfTokens,
      files_read: fileSpecs.map(([n]) => n),
      missing_files: missing,
      stale: isStale,
      over_cap: payloadTokens > CAP_TOKENS,
      last_sleep: lastSleepRaw ?? null,
      hook_parts: hookEvent ? outputs.length : null,
      part_bytes: hookEvent ? outputs.map((o) => Buffer.byteLength(o, "utf8") + 1) : null,
    },
  });

  // Catch-up: every new session is an "opportunity" to run a missed REM slot.
  // Fire REM in --if-due mode, fully detached, AFTER the injection is already
  // on stdout — it must never delay or block session start. --if-due exits
  // immediately when a run isn't owed, and can never double-run a slot, so
  // this is safe to fire on ordinary wakes. A fetch-only wake must not start
  // a mind writer; the separate scheduler remains independent of wake.
  if (!upstream) try {
    const bun = process.env.CIRCADIAN_BUN_BIN || join(homedir(), ".bun/bin/bun");
    // popmem WS-F switchover: rem.ts's editor-grammar wave is retired; the
    // scheduled payload is now rem-popmem.ts (stack -> propagation judgment
    // -> decay -> render -> greeting -> mind commit). Same --if-due contract.
    const child = spawn(bun, ["run", join(CIRCADIAN_HOME, "src/rem-popmem.ts"), "--if-due"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CIRCADIAN_INTERNAL: "1" },
    });
    child.unref();
  } catch {
    // a failed catch-up spawn must never affect the wake injection
  }

  process.exit(0);
}

// Law 7: wake must never block a session. Even an unexpected exception emits
// a failed event (never silent) but still exits 0 so the session proceeds.
// Statusline freshness anchor: every session start rewrites the cached
// vitals line, so bin/circadian-statusline never serves a line older than
// the current session. Detached — never delays wake injection.
// `wake.ts --part k` is hook slot k of a Claude Code wake (circ-29); plain
// `wake.ts` is part 1, which composes and delivers the wake.
// Made Well workers start clean: no wake, no capture, no sleep. Silent by design.
if (process.env.MW_WORKER === "1") process.exit(0);
const partFlag = process.argv.indexOf("--part");
const PART = partFlag >= 0 ? Number(process.argv[partFlag + 1]) : 1;
if (Number.isInteger(PART) && PART >= 2) {
  logInvocation({ script: "wake", mode: `part-${PART}` });
  runPart(PART).catch((e) => {
    emit({
      process: "wake",
      phase: "part",
      outcome: "failed",
      summary: `wake part ${PART} threw unexpectedly; that part was not delivered`,
      context: { part: PART, error: (e as Error).message },
      cause: (e as Error).message,
      next_action: "inspect logs/circadian.events.jsonl for this failed event and the session's spool under logs/wake-parts/",
    });
    process.exit(0);
  });
} else {
  refreshStatusline();
  logInvocation({ script: "wake" });
  runHook().catch((e) => {
    emit({
      process: "wake",
      phase: "hook",
      outcome: "failed",
      summary: "wake hook threw unexpectedly; injection may be incomplete",
      context: { error: (e as Error).message },
      cause: (e as Error).message,
      next_action:
        "inspect logs/circadian.events.jsonl for the failed event; verify mind/ files are readable and CIRCADIAN_HOME is set correctly",
    });
    process.exit(0);
  });
}
