#!/usr/bin/env bun
/**
 * doctor.ts — circadian observability surface.
 *
 * The single honest health surface. READS logs/circadian.events.jsonl (the obs
 * ledger) — it does NOT re-derive health by re-running processes. Cheap
 * liveness probes (LLM curl, transcript existence, git status, file sizes)
 * are fine; re-invoking wake/sleep/graze/rem is not.
 *
 * For each process (wake, graze, sleep, rem) it reports:
 *   - when it last emitted (last event timestamp, human-readable age)
 *   - its last outcome (ok / idle / degraded / failed)
 *   - whether any failed/degraded event is recent AND unaddressed (no
 *     subsequent ok from the same process)
 *
 * Cardinal check (the core doctrine): a process that SHOULD have run but
 * produced NO event in its expected window = FAIL. Silent operation is the
 * cardinal sin — the one thing the entire lineage exists to prevent.
 *
 * Expected windows:
 *   rem   — 15h  (scheduled twice daily: 09:00 & 21:00; always expected)
 *   wake  — 48h  (per-session; expected when session evidence exists)
 *   sleep — 48h  (per-session; expected when session evidence exists)
 *   graze — 48h  (per-session; expected when session evidence exists)
 *
 * Exit code: 0 if no FAIL, 1 if any FAIL. --json for machine output.
 * --quiet prints only non-OK lines.
 */

import { llmApiKey } from "./env.ts";
import * as fs from "fs";
import * as path from "path";
import { homedir } from "os";
import { execSync } from "child_process";
import { ok, correlation } from "./obs.ts";
import { selfSimilarity, detectSelfStutter } from "./immune.ts";
import { adaptRenderedForStutterCheck, parseSelfSections } from "./migrate.ts";
import { isPendingEntryStuck, PENDING_ATTEMPTS_CAP, PENDING_STALE_HOURS } from "./sleep.ts";
import { WAKE_PARTS } from "./wake-payload.ts";
import { hiveTransfer } from "./mind-transfer.ts";
import { firstUserTurnFromTranscript, isDroneOpening, isFleetPacketOpening } from "./provenance.ts";

const CIRCADIAN_HOME = process.env.CIRCADIAN_HOME || path.join(homedir(), "circadian");
const LOG_DIR = path.join(CIRCADIAN_HOME, "logs");
const EVENTS_LEDGER = path.join(LOG_DIR, "circadian.events.jsonl");
const MIND_DIR = path.join(CIRCADIAN_HOME, "mind");
const EPISODES_DIR = path.join(MIND_DIR, "episodes");
// FIXED CONTRACT (W1): failed sleep drafts queue here for REM-driven re-run.
const PENDING_SLEEP_QUEUE = path.join(LOG_DIR, "pending-sleep.jsonl");
const PENDING_SLEEP_DEAD = path.join(LOG_DIR, "pending-sleep.dead.jsonl");
const PENDING_SLEEP_DEAD_ARCHIVE = path.join(LOG_DIR, "pending-sleep.dead-archive.jsonl");
const LLM_BASE_URL =
  process.env.CIRCADIAN_LLM_BASE_URL || process.env.LOCAL_LLM_BASE_URL || "http://127.0.0.1:10240/v1";
const LLM_API_KEY = llmApiKey();
// The mlx-omni-server markup patch (2026-07-23) lives in site-packages — one
// package upgrade away from silently regressing to the episode-killing crash.
const LLM_LOGGER_FILE =
  process.env.CIRCADIAN_LLM_LOGGER_FILE ||
  path.join(homedir(), "local-llm", "venv", "lib", "python3.11", "site-packages", "mlx_omni_server", "utils", "logger.py");

// Transcript dirs for session-evidence probing (cheap liveness probe, not a
// process re-run). Claude Code uses ~/.claude/projects; pi uses ~/.pi/agent/sessions.
const PROJECTS_DIR = process.env.CIRCADIAN_PROJECTS_DIR || path.join(homedir(), ".claude", "projects");
const PI_SESSIONS_DIR = path.join(homedir(), ".pi", "agent", "sessions");

// Expected windows (hours)
const REM_EXPECTED_HOURS = 15; // twice daily at 09:00 & 21:00
const SESSION_EXPECTED_HOURS = 48; // sessions should happen at least every 48h
const UNADDRESSED_WINDOW_HOURS = 24; // degraded/failed within this window is "recent"
const CAPS: Record<string, number> = {
  "SELF.md": 6000,
  "USER.md": 2000,
  "NOW.md": 3000,
  "compost.md": 1000,
};

type Level = "OK" | "IDLE" | "WARN" | "FAIL";

interface CircadianEvent {
  ts: string;
  process: string;
  phase: string;
  outcome: "ok" | "idle" | "degraded" | "failed";
  summary: string;
  context?: Record<string, unknown>;
  cause?: string;
  next_action?: string;
  session_id?: string;
  correlation_id?: string;
}

interface Check {
  name: string;
  level: Level;
  detail: string;
}

const checks: Check[] = [];
function add(name: string, level: Level, detail: string) {
  checks.push({ name, level, detail });
}

function readOrEmpty(p: string): string {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

function tokensOf(text: string): number {
  return Math.ceil(text.length / 4);
}

function hoursSince(iso: string): number | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return (Date.now() - t) / 3_600_000;
}

function fmtAge(hours: number): string {
  if (hours < 1) return `${Math.round(hours * 60)}m ago`;
  if (hours < 48) return `${hours.toFixed(1)}h ago`;
  return `${(hours / 24).toFixed(1)}d ago`;
}

function tryExec(cmd: string): { ok: boolean; out: string } {
  try {
    return { ok: true, out: execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() };
  } catch (e: any) {
    return { ok: false, out: (e.stdout || "") + (e.stderr || e.message || "") };
  }
}

// ---------- read the ledger ----------

function readLedger(): CircadianEvent[] {
  const raw = readOrEmpty(EVENTS_LEDGER);
  const events: CircadianEvent[] = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      events.push(JSON.parse(t));
    } catch {
      // skip unparseable lines — but note them
    }
  }
  // Sort by timestamp ascending so "last" = most recent
  return events.sort((a, b) => (a.ts < b.ts ? -1 : 1));
}

function eventsFor(events: CircadianEvent[], process: string): CircadianEvent[] {
  return events.filter((e) => e.process === process);
}

// ---------- unaddressed failures ----------

/**
 * A degraded/failed event is "unaddressed" if it is recent (within
 * UNADDRESSED_WINDOW_HOURS) and no subsequent ok event from the SAME process
 * has been emitted — meaning the issue was never resolved.
 */
function findUnaddressed(procEvents: CircadianEvent[]): CircadianEvent[] {
  const cutoff = Date.now() - UNADDRESSED_WINDOW_HOURS * 3_600_000;
  const unaddressed: CircadianEvent[] = [];
  for (const e of procEvents) {
    if (e.outcome !== "degraded" && e.outcome !== "failed") continue;
    const evtTime = Date.parse(e.ts);
    if (Number.isNaN(evtTime) || evtTime < cutoff) continue;
    // Recovery = a subsequent ok from the same process
    const hasRecovery = procEvents.some((f) => f.outcome === "ok" && Date.parse(f.ts) > evtTime);
    if (!hasRecovery) unaddressed.push(e);
  }
  return unaddressed;
}

// ---------- session evidence (cheap probe) ----------

/**
 * A worker (fleet drone) session never owes wake/graze/sleep: its hooks exit 0
 * by design and its episode/checkpoint are gated by the provenance guards.
 * The doctor must not read a drone transcript as a regular session that failed
 * to wake. MW_WORKER is the live flag; historical transcripts are classified by
 * their opening user turn, the same rule sleep.ts/graze.ts use.
 */
export function isWorkerTranscript(transcriptPath: string): boolean {
  if (process.env.MW_WORKER === "1") return true;
  const first = firstUserTurnFromTranscript(transcriptPath, 256_000);
  return isDroneOpening(first) || isFleetPacketOpening(first, transcriptPath);
}

/**
 * Walk transcript directories for .jsonl files modified within the expected
 * window. This is a cheap filesystem probe — NOT a process re-run. It tells
 * us whether a REGULAR session "should have" triggered wake/sleep/graze;
 * worker sessions are excluded, since they correctly emit none of those.
 */
function findRecentTranscripts(
  dirs: string[],
  maxAgeHours: number,
  opts: { regularOnly?: boolean } = {}
): { found: boolean; latest: number | null } {
  const regularOnly = opts.regularOnly ?? true;
  const cutoff = Date.now() - maxAgeHours * 3_600_000;
  let latest = 0;
  const maxDepth = 5;
  const maxFiles = 5000;
  let fileCount = 0;

  function walk(d: string, depth: number) {
    if (depth > maxDepth || fileCount > maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (fileCount > maxFiles) return;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.name.endsWith(".jsonl")) {
        fileCount++;
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs > cutoff && (!regularOnly || !isWorkerTranscript(full)) && st.mtimeMs > latest) {
            latest = st.mtimeMs;
          }
        } catch {
          /* ignore */
        }
      }
    }
  }

  for (const dir of dirs) {
    if (fs.existsSync(dir)) walk(dir, 0);
  }

  return { found: latest > 0, latest: latest || null };
}

// ---------- context summariser ----------

function summarizeContext(ctx: Record<string, unknown> | undefined): string {
  if (!ctx) return "";
  const parts: string[] = [];
  if (ctx.payload_tokens) parts.push(`payload ${ctx.payload_tokens}t`);
  if (ctx.worldview_tokens) parts.push(`worldview ${ctx.worldview_tokens}t`);
  if (ctx.missing_files && Array.isArray(ctx.missing_files) && (ctx.missing_files as string[]).length > 0)
    parts.push(`missing ${(ctx.missing_files as string[]).length}`);
  if (ctx.absorbed !== undefined) parts.push(`absorbed ${ctx.absorbed}`);
  if (ctx.shed !== undefined) parts.push(`shed ${ctx.shed}`);
  if (ctx.backlog_remaining !== undefined) parts.push(`backlog ${ctx.backlog_remaining}`);
  if (ctx.arc) parts.push(`arc: ${ctx.arc}`);
  if (ctx.transcript_chars) parts.push(`${ctx.transcript_chars} chars`);
  if (ctx.stale === true) parts.push("STALE");
  if (ctx.over_cap === true) parts.push("OVER-CAP");
  if (ctx.checkpoints !== undefined) parts.push(`${ctx.checkpoints} checkpoints`);
  if (ctx.dropped_sections !== undefined) parts.push(`pruned ${ctx.dropped_sections}`);
  return parts.length > 0 ? ` — ${parts.join(", ")}` : "";
}

// ---------- per-process check ----------

function checkProcess(
  name: string,
  events: CircadianEvent[],
  expectedWindowHours: number,
  shouldHaveRun: boolean
): void {
  const procEvents = eventsFor(events, name);

  if (procEvents.length === 0) {
    // Cardinal check: process should have run but produced NO event at all
    if (shouldHaveRun) {
      add(
        name,
        "FAIL",
        `no ${name} event in ledger — expected within ${expectedWindowHours}h but produced NO event (SILENT OPERATION — cardinal sin)`
      );
    } else {
      add(
        name,
        "WARN",
        `no ${name} event in ledger — no session evidence to confirm it should have run`
      );
    }
    return;
  }

  const last = procEvents[procEvents.length - 1];
  const lastAgeH = hoursSince(last.ts);
  const lastAgeStr = lastAgeH === null ? "unknown age" : fmtAge(lastAgeH);

  // Unaddressed degraded/failed events (recent, no subsequent ok from same process)
  const unaddressed = findUnaddressed(procEvents);

  let detail = `last event ${lastAgeStr}: ${last.outcome} in ${last.phase}`;
  if (last.summary) detail += ` — ${last.summary}`;
  detail += summarizeContext(last.context);

  // Determine level — most severe wins
  let level: Level;

  if (unaddressed.length > 0 || last.outcome === "failed") {
    // Unaddressed failure or last event is failed → FAIL
    level = "FAIL";
    if (unaddressed.length > 0) {
      const details = unaddressed
        .map((e) => `${e.phase}: ${e.summary} (${fmtAge(hoursSince(e.ts) ?? 0)})`)
        .join("; ");
      detail += `\n           ${unaddressed.length} unaddressed ${unaddressed.length === 1 ? "event" : "events"}: ${details}`;
    }
  } else if (lastAgeH !== null && lastAgeH > expectedWindowHours && shouldHaveRun) {
    // Cardinal check: should have run but last event is too old
    level = "FAIL";
    detail += `\n           CARDINAL: expected ${name} within ${expectedWindowHours}h, last event ${lastAgeStr} (SILENT OPERATION)`;
  } else if (lastAgeH !== null && lastAgeH > expectedWindowHours && !shouldHaveRun) {
    // Stale but no session evidence — can't confirm it should have run
    level = "WARN";
    detail += `\n           stale (${lastAgeStr}) but no session evidence to confirm ${name} should have run`;
  } else if (last.outcome === "degraded") {
    level = "WARN";
  } else if (last.outcome === "idle") {
    level = "IDLE";
  } else {
    level = "OK";
  }

  add(name, level, detail);
}

// ---------- supplementary cheap probes ----------

function checkLedger(events: CircadianEvent[]): void {
  if (!fs.existsSync(EVENTS_LEDGER)) {
    add(
      "events ledger",
      "FAIL",
      `${EVENTS_LEDGER} does not exist — no process has emitted any event; the system is operating silently (cardinal sin)`
    );
  } else if (events.length === 0) {
    add(
      "events ledger",
      "FAIL",
      `${EVENTS_LEDGER} exists but is empty — no process has emitted any event; the system is operating silently (cardinal sin)`
    );
  } else {
    const last = events[events.length - 1];
    const age = hoursSince(last.ts);
    add(
      "events ledger",
      "OK",
      `${events.length} events, last ${age === null ? "unknown" : fmtAge(age)} (${last.process}/${last.phase} ${last.outcome})`
    );
  }
}

export async function probeLLMService(base: string, key: string): Promise<Check> {
  const url = base.replace(/\/$/, "") + "/models";
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 200) {
      return { name: "LLM service", level: "OK", detail: `reachable at ${base}` };
    }
    if (res.status === 401 || res.status === 403) {
      return { name: "LLM service", level: "WARN", detail: `authentication failed at ${base} (HTTP ${res.status}) — check CIRCADIAN_LLM_API_KEY or MODAL_PROXY_TOKEN_ID/MODAL_PROXY_TOKEN_SECRET` };
    }
    return { name: "LLM service", level: "WARN", detail: `HTTP ${res.status} at ${base} — rem/sleep drafting will fail; failed sleep drafts await recovery in logs/pending-sleep.jsonl (pending sleep queue)` };
  } catch {
    return { name: "LLM service", level: "WARN", detail: `not reachable at ${base} — rem/sleep drafting will fail; failed sleep drafts await recovery in logs/pending-sleep.jsonl (pending sleep queue)` };
  }
}

async function checkLLM(): Promise<void> {
  checks.push(await probeLLMService(LLM_BASE_URL, LLM_API_KEY));
}

/**
 * Guards the 2026-07-23 root-cause patch: mlx-omni-server's RichHandler must
 * keep markup=False, or bracketed payloads crash request logging mid-request
 * (500/empty -> clients see "empty content" while /models stays 200). The
 * patch is in site-packages, so an upgrade silently reverts it — this check
 * makes the regression loud instead of silent. FAIL on markup=True (the exact
 * killer state), WARN when the file is gone (package changed; re-verify).
 */
function checkLLMPatchIntegrity(): void {
  const raw = readOrEmpty(LLM_LOGGER_FILE);
  if (!raw && !process.env.CIRCADIAN_LLM_LOGGER_FILE && !fs.existsSync(path.join(homedir(), "local-llm"))) {
    add("LLM patch integrity", "IDLE", "mlx-omni-server install not present — macOS markup patch not applicable");
    return;
  }
  if (!raw) {
    add(
      "LLM patch integrity",
      "WARN",
      `${LLM_LOGGER_FILE} not found — mlx-omni-server moved or was upgraded; re-verify the markup=False patch (see ~/dotfiles/launchagents/LOCALLLM.md)`
    );
    return;
  }
  if (raw.includes("markup=False")) {
    add("LLM patch integrity", "OK", "markup=False patch present — bracketed payloads cannot crash request logging");
  } else if (raw.includes("markup=True")) {
    add(
      "LLM patch integrity",
      "FAIL",
      `markup=True in ${LLM_LOGGER_FILE} — the episode-killing rich-markup crash is BACK (site-packages upgraded?). Fix: set markup=False in that file, then launchctl kickstart -k gui/$UID/com.localllm.server`
    );
  } else {
    add(
      "LLM patch integrity",
      "WARN",
      `no markup setting found in ${LLM_LOGGER_FILE} — package layout changed; re-verify manually`
    );
  }
}

/** HARNESS-AWARE session hooks (brief 05).
 *
 * The original check read only ~/.claude/settings.json — so from a pi session
 * doctor reported "hooks installed in Claude Code" while the pi extension
 * could be missing entirely (it passed by luck on machines where CC happens
 * to be wired). Now: detect which harness(es) have recent session evidence
 * (the same transcript probe the per-process checks use) and verify each
 * ACTIVE harness's own registration surface:
 *
 *   Claude Code → ~/.claude/settings.json mentions wake.ts/sleep.ts and either
 *                 graze.ts or circadian-graze-gate (gate execs graze.ts when due).
 *   pi          → ~/.pi/agent/extensions/circadian-mind.ts — a generated SHIM
 *                 whose whole body is one default re-export. Resolve the
 *                 re-export target FROM THE SHIM CONTENT (never hard-coded,
 *                 so any install location works), then verify the target
 *                 exists and references all three processes (markers: spawns
 *                 of wake.ts, graze.ts --worker, sleep.ts --worker).
 *
 * Severity stays WARN on any gap — registration drift is worth a look, never
 * a page; the per-process ledger checks own FAIL semantics. File presence is
 * the probe; whether pi has actually /reload-loaded the extension is out of
 * scope. Both harnesses can be live simultaneously — report per harness. */
/** CC settings.json hook markers — graze counts if graze.ts OR circadian-graze-gate appears. */
export function ccSettingsMissingHooks(settingsText: string): string[] {
  const missing: string[] = [];
  if (!settingsText.includes("wake.ts")) missing.push("wake.ts");
  // A Claude Code wake over the 10,000-character hook cap arrives as parts;
  // an unwired slot leaves its part (often a constitution) out of context.
  else {
    const unwired: number[] = [];
    for (let k = 2; k <= WAKE_PARTS; k++)
      if (!new RegExp(`wake\\.ts --part ${k}(?!\\d)`).test(settingsText)) unwired.push(k);
    if (unwired.length) missing.push(`wake.ts --part ${unwired.join(",")} (re-run install.sh)`);
  }
  if (!settingsText.includes("sleep.ts")) missing.push("sleep.ts");
  const grazePresent =
    settingsText.includes("graze.ts") || settingsText.includes("circadian-graze-gate");
  if (!grazePresent) missing.push("graze.ts");
  return missing;
}

/** Read a settings file path and return missing CC hook markers. */
export function ccSettingsMissingHooksFromPath(settingsPath: string): string[] {
  const raw = readOrEmpty(settingsPath);
  if (!raw) return ["wake.ts", "sleep.ts", "graze.ts"];
  return ccSettingsMissingHooks(raw);
}

function checkHooks(): void {
  const ccActive = findRecentTranscripts([PROJECTS_DIR], SESSION_EXPECTED_HOURS).found;
  const piActive = findRecentTranscripts([PI_SESSIONS_DIR], SESSION_EXPECTED_HOURS).found;

  if (!ccActive && !piActive) {
    add(
      "session hooks",
      "WARN",
      "no recent session evidence for either harness — wake/sleep/graze registration can't be verified"
    );
    return;
  }

  const parts: string[] = [];
  let anyGap = false;

  if (ccActive) {
    const settingsPath = path.join(homedir(), ".claude", "settings.json");
    const raw = readOrEmpty(settingsPath);
    if (!raw) {
      anyGap = true;
      parts.push("CC: WARN — ~/.claude/settings.json not found");
    } else {
      const missing = ccSettingsMissingHooks(raw);
      if (missing.length === 0) {
        parts.push("CC: ok (wake + sleep + graze in settings.json)");
      } else {
        anyGap = true;
        parts.push(`CC: WARN — ${missing.map((m) => m.replace(".ts", "")).join(", ")} missing from settings.json`);
      }
    }
  }

  if (piActive) {
    const shimPath = path.join(homedir(), ".pi", "agent", "extensions", "circadian-mind.ts");
    const shim = readOrEmpty(shimPath);
    if (!shim) {
      anyGap = true;
      parts.push("pi: WARN — extension shim missing at ~/.pi/agent/extensions/circadian-mind.ts");
    } else {
      const m = shim.match(/export\s*\{\s*default\s*\}\s*from\s*["']([^"']+)["']/);
      const target = m?.[1];
      if (!target) {
        anyGap = true;
        parts.push("pi: WARN — shim has no default re-export (hand-edited? regenerate via install.sh)");
      } else {
        const real = readOrEmpty(target);
        if (!real) {
          anyGap = true;
          parts.push(`pi: WARN — shim re-export target ${target} not found`);
        } else {
          const missing = ["wake.ts", "sleep.ts", "graze.ts"].filter((p) => !real.includes(p));
          if (missing.length === 0) {
            parts.push(`pi: ok (shim → ${target} spawns wake + sleep + graze)`);
          } else {
            anyGap = true;
            parts.push(`pi: WARN — ${target} has no ${missing.map((x) => x.replace(".ts", "")).join(", ")} reference`);
          }
        }
      }
    }
  }

  add(
    "session hooks",
    anyGap ? "WARN" : "OK",
    parts.join("; ") + (anyGap ? " — memory won't inject/deposit/checkpoint on the gapped harness" : "")
  );
}

// The founding commit is the earliest commit, not the most recent REM write.
// Unknown founding age must never suppress the cardinal silence check.
function foundingAgeHours(): number | null {
  const r = tryExec(`git -C ${JSON.stringify(MIND_DIR)} log --reverse --format=%cI 2>/dev/null`);
  return r.ok && r.out ? hoursSince(r.out.split("\n")[0]) : null;
}

function checkMindRepo(): void {
  const r = tryExec(`cd ${JSON.stringify(MIND_DIR)} && git rev-parse --is-inside-work-tree 2>/dev/null`);
  if (!r.ok || r.out.trim() !== "true") {
    add("mind repo", "FAIL", `${MIND_DIR} is not a git repo — history/archive is not being kept`);
    return;
  }
  const lastCommit = tryExec(`cd ${JSON.stringify(MIND_DIR)} && git log -1 --format=%ci 2>/dev/null`);
  if (lastCommit.ok && lastCommit.out) {
    const age = hoursSince(lastCommit.out.replace(" ", "T").replace(" ", ""));
    add("mind repo", "OK", `git repo, last commit ${age === null ? lastCommit.out : fmtAge(age)}`);
  } else {
    add("mind repo", "WARN", "git repo with no commits yet");
  }
}

function checkCaps(): void {
  const over: string[] = [];
  for (const [name, cap] of Object.entries(CAPS)) {
    const text = readOrEmpty(path.join(MIND_DIR, name));
    const tk = tokensOf(text);
    if (tk > cap) over.push(`${name} ${tk}/${cap}`);
  }
  if (over.length === 0) add("token caps", "OK", "all whole-mind files under cap");
  else add("token caps", "WARN", `over cap: ${over.join(", ")}`);
}

/** ECHO WATCH — the organ-level flatline detector.
 *
 * The flatline (2026-07-23) was caught by jrg's gut after ten sessions, not by
 * telemetry. SELF.md got a mutation grammar so echo became structurally
 * impossible there — but USER.md is still a full-document rewrite, and on
 * 2026-07-24 it was caught echoing byte-identically while 919 tokens over
 * target. Any organ that asks a model to reproduce a whole document can flatline,
 * so the pattern gets a named check rather than a log line nobody reads.
 *
 * One echo is noise (an observation genuinely added nothing). A RUN of them is
 * the flatline, and the whole point of this system is that it must never take
 * ten sessions and a human gut to notice. */
function checkEcho(events: CircadianEvent[]): void {
  const userEvents = events.filter((e) => e.process === "rem" && e.phase === "user-model");
  if (userEvents.length === 0) {
    add("echo watch", "IDLE", "no USER-model passes on record yet");
    return;
  }

  // Consecutive echoes, most recent first — a streak is the signal.
  let streak = 0;
  for (let i = userEvents.length - 1; i >= 0; i--) {
    if (userEvents[i].context?.echo === true) streak++;
    else break;
  }

  const last = userEvents[userEvents.length - 1];
  const over = last.context?.over_target_by;

  if (streak === 0) {
    add("echo watch", "OK", `USER-model pass moved the relational model on its last run (${userEvents.length} pass(es) on record)`);
  } else if (streak === 1) {
    add("echo watch", "WARN", `USER.md echoed unchanged on the last pass${over ? ` while ${over}t over target` : ""} — one echo may be honest; two is a flatline`);
  } else {
    add(
      "echo watch",
      "FAIL",
      `USER.md echoed unchanged ${streak} passes in a row${over ? ` while ${over}t over target` : ""} — this organ has flatlined: a full-document rewrite makes copying the model's cheapest valid output. It needs a mutation grammar, not a stronger prompt`
    );
  }
}

/** THE ACCRETION INSTRUMENT (added after the 2026-07-24 accretion wave).
 *
 * Doctrine 1 says "accretion must be a visible number with a guard on it, not a
 * slow silent death" — and for twelve waves the only visible number was SIZE,
 * which cannot distinguish a worldview holding more from one repeating itself.
 * SELF.md reached 42% near-duplicate text while every check said WARN at worst.
 *
 * Redundancy is a better instrument than size precisely because it has no
 * legitimate reason to rise. A mind may honestly need more room; it never needs
 * to say the same thing twice. So this check is allowed to FAIL where the size
 * check only warns. */
function checkRedundancy(): void {
  const targets = ["SELF.md", "USER.md", "NOW.md"];
  const findings: string[] = [];
  let worstRatio = 0;

  for (const name of targets) {
    const text = readOrEmpty(path.join(MIND_DIR, name));
    if (!text) continue;
    const sim = selfSimilarity(text);
    if (sim.ratio > worstRatio) worstRatio = sim.ratio;
    if (sim.ratio > 0.10) {
      findings.push(
        `${name} ${(sim.ratio * 100).toFixed(1)}% redundant` +
        (sim.worstOffender ? ` (${sim.worstOffender.copies}x "${sim.worstOffender.text.slice(0, 45)}...")` : "")
      );
    }
  }

  if (findings.length === 0) {
    add("worldview redundancy", "OK", `all mind files under 10% self-similarity (worst ${(worstRatio * 100).toFixed(1)}%)`);
  } else if (worstRatio > 0.25) {
    add("worldview redundancy", "FAIL", `${findings.join("; ")} — the worldview is repeating itself; REM must MERGE/REVISE/RETRACT before absorbing more`);
  } else {
    add("worldview redundancy", "WARN", `${findings.join("; ")} — watch for stutter; distillation is overdue`);
  }
}

/** SEMANTIC STUTTER — the belief-level sibling of checkRedundancy (brief 04).
 *
 * checkRedundancy measures LINE-level duplication and reports 0.0% on the
 * current SELF.md because each paraphrase is a distinct line. The semantic
 * instrument already exists — the migration guard (migrate.ts) runs
 * detectSelfStutter over the adapter-wrapped render before committing — but
 * nothing surfaced it here, so the doctrine section re-accreted a dozen
 * paraphrased "mechanical fidelity" entries while every check said OK.
 *
 * This check runs the SAME pair the migration guard runs —
 * detectSelfStutter(adaptRenderedForStutterCheck(SELF.md)) — consistency is
 * the point, and the adapter is mandatory (parseSelf only reads the v1
 * envelope; unwrapped rendered input parses to silence and the check would
 * lie). Severity follows the accretion-instrument pattern: OK = 0 clusters,
 * WARN = 1, FAIL = >= 2 — redundancy has no legitimate reason to exist, so
 * this instrument is allowed to FAIL. */
function checkSemanticStutter(): void {
  const text = readOrEmpty(path.join(MIND_DIR, "SELF.md"));
  if (!text) {
    add("semantic stutter", "IDLE", "no SELF.md to check");
    return;
  }
  const report = detectSelfStutter(adaptRenderedForStutterCheck(text));
  const total = report.doctrine.length + report.motifs.length;
  if (total === 0) {
    add("semantic stutter", "OK", `no belief stated twice at threshold ${report.threshold}`);
    return;
  }
  // Cluster member numbers cite the rendered Doctrine section 1:1 (paragraph
  // order = the adapter's numbering). Snippet each doctrine cluster's first
  // member so the detail line names the belief, not just its positions — the
  // adapter titles every entry "atom", so titles alone would say nothing.
  const doctrineParagraphs = parseSelfSections(text)
    .doctrine.split("\n\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("(empty"));
  const parts: string[] = [];
  for (const g of report.doctrine) {
    const first = (doctrineParagraphs[g[0].n - 1] ?? "").replace(/\*\*/g, "").trim();
    parts.push(`doctrine {${g.map((d) => "#" + d.n).join(", ")}}${first ? ` "${first.slice(0, 60)}"` : ""}`);
  }
  for (const g of report.motifs) {
    parts.push(`motifs {${g.map((m) => `"${m.slice(0, 40)}"`).join(", ")}}`);
  }
  const detail = `${total} cluster(s): ${parts.join("; ")}`;
  if (total === 1) {
    add("semantic stutter", "WARN", `${detail} — one belief, multiple tellings; REM should merge on the next wave`);
  } else {
    add("semantic stutter", "FAIL", `${detail} — the worldview is saying the same thing ${total} ways; distillation is overdue (see 2026-07-28-the-stutter-resolved)`);
  }
}

export function latestEpisodeProgress(events: CircadianEvent[]) {
  const event = [...events].reverse().find((e) => e.process === "rem" && !e.context?.dry_run && (
    (e.phase === "absorb" && e.context?.episodes !== undefined) ||
    e.context?.absorbed !== undefined || e.context?.shed !== undefined
  ));
  if (!event) return null;
  return {
    absorbed: (event.context?.episodes ?? event.context?.absorbed ?? 0) as number,
    shed: (event.context?.shed ?? 0) as number,
    backlog: (event.context?.deferred ?? event.context?.backlog_remaining ?? 0) as number,
  };
}

function checkEpisodes(events: CircadianEvent[]): void {
  let waiting: string[] = [];
  try {
    waiting = fs.readdirSync(EPISODES_DIR).filter((f) => f.endsWith(".md") && f !== ".gitkeep");
  } catch {
    add("episode pipeline", "WARN", `episodes/ dir missing at ${EPISODES_DIR}`);
    return;
  }

  const remEvents = eventsFor(events, "rem");
  if (remEvents.length === 0) {
    if (waiting.length === 0) {
      add("episode pipeline", "IDLE", "no episodes waiting, no rem events in ledger");
    } else {
      add("episode pipeline", "WARN", `${waiting.length} episode(s) present but no rem events in ledger — backlog may be stuck`);
    }
    return;
  }

  const progress = latestEpisodeProgress(remEvents);
  if (!progress) {
    const last = remEvents[remEvents.length - 1];
    add("episode pipeline", "IDLE", `no episodes waiting; last rem event: ${last.phase} ${last.outcome}`);
    return;
  }

  const { absorbed, shed, backlog } = progress;

  if (waiting.length === 0) {
    add("episode pipeline", "IDLE", `no episodes waiting to digest; last rem: absorbed ${absorbed}, shed ${shed}, backlog ${backlog}`);
  } else if (absorbed === 0 && shed === 0) {
    add("episode pipeline", "WARN", `${waiting.length} episode(s) present but last rem commit absorbed/shed nothing — possible stuck digest`);
  } else {
    add("episode pipeline", "OK", `${waiting.length} episode(s) present; last rem: absorbed ${absorbed}, shed ${shed}, backlog ${backlog}`);
  }
}

// ---------- worldview motion (flatline guard) ----------

/**
 * The anima failure mode: REM commits "absorbed N" every wave while SELF.md
 * never changes — digestion narrated, not performed. rem.ts stamps each
 * scoreboard rem event with self_changed; this check reads the trail.
 * One flatline wave can be legitimate (episodes genuinely taught nothing
 * new). Consecutive flatlines across waves that DID absorb episodes mean
 * the worldview has stopped metabolizing — the greeting goes stale and the
 * whole cycle becomes theater. That is FAIL, not WARN.
 */
function checkWorldviewMotion(): void {
  const raw = readOrEmpty(path.join(MIND_DIR, "scoreboard.jsonl"));
  const remEvents: { ts: string; self_changed?: boolean; composted?: string[] }[] = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const e = JSON.parse(t);
      if (e.type === "rem") remEvents.push(e);
    } catch {
      /* unparseable lines are checkLedger's problem */
    }
  }
  if (remEvents.length === 0) {
    add("worldview motion", "IDLE", "no rem events in scoreboard yet");
    return;
  }

  // Only waves that digested something count — an idle wave changing nothing
  // is correct behavior, not a flatline.
  const digestingWaves = remEvents.filter((e) => (e.composted?.length ?? 0) > 0);
  const stamped = digestingWaves.filter((e) => e.self_changed !== undefined);
  if (stamped.length === 0) {
    add("worldview motion", "IDLE", "no rem events carry self_changed yet (stamp added 2026-07-24); next wave will report");
    return;
  }

  let consecutiveFlat = 0;
  for (let i = stamped.length - 1; i >= 0; i--) {
    if (stamped[i].self_changed === false) consecutiveFlat++;
    else break;
  }

  if (consecutiveFlat === 0) {
    add("worldview motion", "OK", `last digesting wave rewrote SELF.md (${stamped.length} stamped wave(s) on record)`);
  } else if (consecutiveFlat === 1) {
    add("worldview motion", "WARN", "last digesting wave left SELF.md unchanged — one echo can be legitimate; two is a flatline");
  } else {
    add("worldview motion", "FAIL", `${consecutiveFlat} consecutive digesting waves left SELF.md unchanged — REM is narrating digestion without performing it; the greeting is going stale. Check the LLM at :10240 (echoing input?) and the size of the meal.`);
  }
}

// ---------- pending sleep queue (W1 contract) ----------

interface PendingSleepEntry {
  session_id?: string;
  attempts?: number;
  queued_at?: string;
}

/**
 * Reads logs/pending-sleep.jsonl. The file does not exist until W1 lands and
 * a failure occurs — absent means nothing is awaiting recovery, not an error.
 * A non-empty queue is always at least WARN (work is owed); an entry at the
 * attempts cap or older than PENDING_STALE_HOURS has survived multiple REM
 * drains and needs a human decision -> FAIL.
 */
function checkPendingSleepQueue(): void {
  const raw = readOrEmpty(PENDING_SLEEP_QUEUE);
  if (!raw.trim()) {
    add("pending sleep queue", "IDLE", "no queued episodes; nothing awaiting recovery");
    return;
  }

  const entries: PendingSleepEntry[] = [];
  let unparseable = 0;
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      entries.push(JSON.parse(t));
    } catch {
      unparseable++;
    }
  }

  const stuck = entries.filter((e) => isPendingEntryStuck(e));
  const ages = entries
    .map((e) => (e.queued_at !== undefined ? hoursSince(e.queued_at) : null))
    .filter((h): h is number => h !== null)
    .sort((a, b) => b - a);
  const countStr = `${entries.length} episode(s) awaiting sleep re-run, oldest ${ages.length > 0 ? fmtAge(ages[0]) : "unknown age"}`;
  const corruptStr = unparseable > 0 ? `; ${unparseable} unparseable line(s) — queue corruption` : "";

  if (stuck.length > 0) {
    const names = stuck.map((e) => e.session_id ?? "unknown").join(", ");
    add(
      "pending sleep queue",
      "FAIL",
      `${stuck.length} stuck (attempts >= ${PENDING_ATTEMPTS_CAP} or queued > ${PENDING_STALE_HOURS}h): ${names} — survived multiple REM drains; human decision required (${countStr})${corruptStr}`
    );
  } else {
    add("pending sleep queue", "WARN", `${countStr}${corruptStr}`);
  }
}

// ---------- dead-letter archive ----------

/**
 * Dead letters are episodes that never became memory. They are archived, not
 * deleted: each one is evidence of a drafting failure that a human may still
 * want to read or replay. The check exists because an archive that only grows
 * is invisible, and this one reached 104 entries before anyone noticed. The
 * drain rotates entries older than DEAD_LETTER_RETENTION_DAYS into
 * pending-sleep.dead-archive.jsonl; this surface reports what remains live.
 */
export function deadLetterSummary(raw: string): { count: number; oldestHours: number | null; unparseable: number } {
  let count = 0;
  let unparseable = 0;
  const ages: number[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { queued_at?: string; ts?: string };
      count += 1;
      const age = hoursSince(entry.queued_at ?? entry.ts ?? "");
      if (age !== null) ages.push(age);
    } catch {
      unparseable += 1;
    }
  }
  ages.sort((a, b) => b - a);
  return { count, oldestHours: ages.length > 0 ? ages[0] : null, unparseable };
}

function checkPendingSleepDeadLetters(): void {
  const raw = readOrEmpty(PENDING_SLEEP_DEAD);
  // Rotated entries are still evidence; report them so a clean live file never
  // reads as "nothing ever failed".
  const archived = readOrEmpty(PENDING_SLEEP_DEAD_ARCHIVE).split("\n").filter((l) => l.trim()).length;
  const archiveNote = archived > 0 ? `; ${archived} rotated to pending-sleep.dead-archive.jsonl` : "";
  if (!raw.trim()) {
    add("sleep dead letters", "IDLE", `no dead-lettered episodes awaiting review${archiveNote}`);
    return;
  }
  const { count, oldestHours, unparseable } = deadLetterSummary(raw);
  add(
    "sleep dead letters",
    "WARN",
    `${count} episode(s) dead-lettered, oldest ${oldestHours !== null ? fmtAge(oldestHours) : "unknown age"} — each never became memory; review ${PENDING_SLEEP_DEAD} (old or source-gone entries rotate to pending-sleep.dead-archive.jsonl)${archiveNote}${unparseable > 0 ? `; ${unparseable} unparseable line(s)` : ""}`
  );
}

// ---------- scheduled REM ----------

function checkSystemdTimer(): void {
  const enabled = tryExec("systemctl --user is-enabled circadian-rem.timer");
  const timers = tryExec("systemctl --user list-timers --all --no-legend --no-pager circadian-rem.timer");
  const line = timers.out.split("\n").find((l) => /\bcircadian-rem\.timer\b/.test(l));
  const hasNext = timers.ok && line && !/^\s*(?:n\/a|-)\s/.test(line);
  if (enabled.ok && enabled.out.trim() === "enabled" && hasNext) {
    add("systemd user timer", "OK", `circadian-rem.timer enabled, next run: ${line!.trim()}`);
  } else {
    add("systemd user timer", "WARN", `circadian-rem.timer ${enabled.ok ? enabled.out.trim() : "unavailable"}; ${!timers.ok ? "cannot query next run" : hasNext ? "next run scheduled" : "no next run scheduled"}`);
  }
}

// ---------- launchd agents ----------

/**
 * Which circadian launchd agents this machine's role actually owes.
 * A follower (circadian.hiveTransfer set) lands hive's mind on its nightly
 * `com.circadian.rem` job; it must NOT carry a catch-up agent, because that
 * payload runs REM and the join makes hive the only REM. A standalone Mac
 * still needs catch-up so a slot missed while the lid was closed runs later.
 */
export function expectedLaunchdLabels(follower: boolean, platform: NodeJS.Platform = process.platform): string[] {
  if (!follower && platform === "darwin") return ["com.circadian.rem", "com.circadian.rem-catchup", "com.circadian.doctor"];
  return ["com.circadian.rem", "com.circadian.doctor"];
}

/**
 * Parses `launchctl list` columns: PID (or "-"), last-exit Status, Label.
 * Non-zero last exit is WARN, never FAIL — the ledger's unaddressed-failure
 * logic already owns FAIL semantics; failing here too would cry wolf.
 */
function checkLaunchdAgents(follower: boolean): void {
  const r = tryExec("launchctl list");
  if (!r.ok) {
    add("launchd agents", "WARN", `launchctl unavailable — cannot verify scheduled agents (${r.out.split("\n")[0] || "no output"})`);
    return;
  }

  const labels = expectedLaunchdLabels(follower);
  const statusOf: Record<string, number> = {};
  for (const line of r.out.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 3) continue;
    const status = Number.parseInt(cols[1], 10);
    if (labels.includes(cols[2]) && !Number.isNaN(status)) statusOf[cols[2]] = status;
  }

  const missing = labels.filter((l) => !(l in statusOf));
  const nonzero = labels.filter((l) => statusOf[l] !== undefined && statusOf[l] !== 0);
  if (missing.length === 0 && nonzero.length === 0) {
    add("launchd agents", "OK", `${labels.length} agents loaded, all last exits 0`);
    return;
  }
  const parts: string[] = [];
  if (nonzero.length > 0)
    parts.push(
      nonzero.map((l) => `${l} last exit ${statusOf[l]} — fossil of a loud failure; clears on next healthy scheduled run`).join("; ")
    );
  if (missing.length > 0) parts.push(`missing: ${missing.join(", ")}`);
  add("launchd agents", "WARN", parts.join("; "));
}

// ---------- render ----------

const ICON: Record<Level, string> = { OK: "✓", IDLE: "•", WARN: "!", FAIL: "✗" };

async function main() {
  const args = process.argv.slice(2);
  const corr = correlation("doctor");
  const events = readLedger();

  // Session evidence: are there recent REGULAR transcripts that imply a
  // session should have triggered wake/sleep/graze? Worker (fleet drone)
  // sessions are excluded — their hooks exit 0 and they deposit no episode.
  const sessionEvidence = findRecentTranscripts([PROJECTS_DIR, PI_SESSIONS_DIR], SESSION_EXPECTED_HOURS);

  // A follower mind (circadian.hiveTransfer set) does not run REM: hive
  // consolidates both minds and this machine lands hive's export nightly.
  // Holding it to a local rem event would cry cardinal silence for a process
  // the join deliberately removed.
  const follower = hiveTransfer(MIND_DIR).length > 0;

  // Core: read the ledger for each process
  checkLedger(events);
  checkProcess("wake", events, SESSION_EXPECTED_HOURS, sessionEvidence.found);
  checkProcess("graze", events, SESSION_EXPECTED_HOURS, sessionEvidence.found);
  const foundingAge = foundingAgeHours();
  // A session in a newly founded mind does not yet owe a sleep event. Once
  // the window closes, silence with session evidence is again a real failure.
  if (eventsFor(events, "sleep").length === 0 && foundingAge !== null && foundingAge < SESSION_EXPECTED_HOURS) {
    add("sleep", "IDLE", `no sleep event yet — mind founded ${fmtAge(foundingAge)}; first ${SESSION_EXPECTED_HOURS}h window still open`);
  } else {
    checkProcess("sleep", events, SESSION_EXPECTED_HOURS, sessionEvidence.found);
  }
  if (follower) {
    add(
      "rem",
      "IDLE",
      "follower mind (circadian.hiveTransfer set): hive runs the one REM; this machine lands hive's mind nightly and sends its episodes, so no local rem event is owed"
    );
  } else {
    checkProcess("rem", events, REM_EXPECTED_HOURS, true); // rem is always expected (time-scheduled)
  }

  // Supplementary cheap probes
  await checkLLM();
  checkLLMPatchIntegrity();
  checkHooks();
  checkMindRepo();
  checkCaps();
  checkRedundancy();
  checkSemanticStutter();
  checkEcho(events);
  checkEpisodes(events);
  checkWorldviewMotion();
  checkPendingSleepQueue();
  checkPendingSleepDeadLetters();
  if (process.platform === "linux") checkSystemdTimer();
  else if (process.platform === "darwin") checkLaunchdAgents(follower);

  const anyFail = checks.some((c) => c.level === "FAIL");

  // --json: machine-readable output, exit 1 on any FAIL
  if (args.includes("--json")) {
    console.log(
      JSON.stringify(
        {
          ts: new Date().toISOString(),
          healthy: !anyFail,
          checks,
        },
        null,
        2
      )
    );
    // Doctor's own ok event — it successfully ran the health check
    ok({
      process: "doctor",
      phase: "health-check",
      correlation_id: corr,
      summary: `doctor run complete: ${checks.length} checks, ${anyFail ? "UNHEALTHY" : "healthy"}`,
      context: {
        checks: checks.length,
        healthy: !anyFail,
        session_evidence: sessionEvidence.found,
        events_in_ledger: events.length,
      },
    });
    process.exit(anyFail ? 1 : 0);
  }

  // Human-readable render
  const quiet = args.includes("--quiet");
  console.log("=== circadian doctor ===\n");
  for (const c of checks) {
    if (quiet && c.level === "OK") continue;
    console.log(`  ${ICON[c.level]} ${c.level.padEnd(4)} ${c.name.padEnd(16)} ${c.detail}`);
  }

  const counts = checks.reduce<Record<string, number>>((a, c) => ((a[c.level] = (a[c.level] || 0) + 1), a), {});
  console.log(
    `\nsummary: ${counts.OK || 0} ok, ${counts.IDLE || 0} idle, ${counts.WARN || 0} warn, ${counts.FAIL || 0} fail`
  );
  if (anyFail) console.log("\nVERDICT: NOT HEALTHY — see ✗ lines above.");
  else if (counts.WARN) console.log("\nVERDICT: working, with warnings (! lines) worth a look.");
  else console.log("\nVERDICT: healthy. Everything that should be running is running.");

  // Doctor's own ok event
  ok({
    process: "doctor",
    phase: "health-check",
    correlation_id: corr,
    summary: `doctor run complete: ${checks.length} checks, ${anyFail ? "UNHEALTHY" : "healthy"}`,
    context: {
      checks: checks.length,
      healthy: !anyFail,
      session_evidence: sessionEvidence.found,
      events_in_ledger: events.length,
    },
  });

  process.exit(anyFail ? 1 : 0);
}

if (import.meta.main) main();
