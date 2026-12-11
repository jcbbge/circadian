// sleep.test.ts — the R7 implicit-ok decision (docs/POPULATION-MEMORY.md §7
// R7), unit-tested over fixture scoreboard JSONL built in-memory. No mocking
// of the function under test; decideImplicitOk is pure (I/O — reading the
// scoreboard and appending the verdict — happens in checkImplicitOk, which
// this suite does not need to exercise to prove the decision logic).
import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { decideImplicitOk, type ImplicitOkDecision } from "./sleep.ts";

function remEvent(ts: string, propagated: string[]): any {
  return { ts, type: "rem", worldview_tokens: 4000, propagated, composted: [] };
}
function verdictEvent(ts: string, basis?: string): any {
  return basis
    ? { ts, type: "verdict", worldview_tokens: 4000, greeting_verdict: "ok", source: "propagation", basis }
    : { ts, type: "verdict", worldview_tokens: 4000, greeting_verdict: "ok" };
}

const NOW = "2026-07-27T22:00:00.000Z";

describe("decideImplicitOk", () => {
  test("appends an implicit ok when the newest rem event propagated a greeting-sourced address", () => {
    const scoreboard = [
      remEvent("2026-07-27T09:00:00.000Z", ["SELF.Doctrine[1]", "NOW.Arc[1]"]),
    ];
    const decision = decideImplicitOk(scoreboard, NOW, 4321);
    expect(decision.event).toEqual({
      ts: NOW,
      type: "verdict",
      worldview_tokens: 4321,
      greeting_verdict: "ok",
      source: "propagation",
      basis: "2026-07-27T09:00:00.000Z",
    });
  });

  test("recognizes all three greeting-sourced prefixes: Arc, FlightPlan, LiveTensions", () => {
    for (const addr of ["NOW.Arc[2]", "NOW.FlightPlan[1]", "NOW.LiveTensions[3]"]) {
      const scoreboard = [remEvent("2026-07-27T09:00:00.000Z", [addr])];
      const decision = decideImplicitOk(scoreboard, NOW, 100);
      expect(decision.event?.basis).toBe("2026-07-27T09:00:00.000Z");
    }
  });

  test("does NOT append when propagated has no greeting-sourced prefix (only Doctrine/Motifs/Serendipity)", () => {
    const scoreboard = [
      remEvent("2026-07-27T09:00:00.000Z", ["SELF.Doctrine[1]", "SELF.Motifs[2]", "NOW.Serendipity[1]"]),
    ];
    const decision = decideImplicitOk(scoreboard, NOW, 100);
    expect(decision.event).toBeNull();
  });

  test("does NOT append when no rem event has ever run", () => {
    const decision = decideImplicitOk([], NOW, 100);
    expect(decision.event).toBeNull();
    expect(decision.reason).toMatch(/no rem event/);
  });

  test("dedupes: a second check against the same rem event appends nothing", () => {
    const remTs = "2026-07-27T09:00:00.000Z";
    const scoreboard = [
      remEvent(remTs, ["NOW.Arc[1]"]),
      verdictEvent("2026-07-27T10:00:00.000Z", remTs), // already credited
    ];
    const decision = decideImplicitOk(scoreboard, NOW, 100);
    expect(decision.event).toBeNull();
    expect(decision.reason).toMatch(/basis dedupe/);
  });

  test("simulated two-SLEEP-runs sequence: first run credits, second run (with the first's own output folded in) dedupes", () => {
    const remTs = "2026-07-27T09:00:00.000Z";
    const scoreboardBeforeFirstSleep = [remEvent(remTs, ["NOW.FlightPlan[1]"])];
    const first = decideImplicitOk(scoreboardBeforeFirstSleep, "2026-07-27T20:00:00.000Z", 100);
    expect(first.event).not.toBeNull();

    // Second SLEEP run sees the scoreboard WITH the first run's appended verdict.
    const scoreboardAfterFirstSleep = [...scoreboardBeforeFirstSleep, first.event!];
    const second = decideImplicitOk(scoreboardAfterFirstSleep, "2026-07-27T22:00:00.000Z", 100);
    expect(second.event).toBeNull();
  });

  test("credits only the NEWEST qualifying rem event when several have propagated", () => {
    const scoreboard = [
      remEvent("2026-07-25T09:00:00.000Z", ["NOW.Arc[1]"]),
      remEvent("2026-07-26T09:00:00.000Z", ["NOW.Arc[1]"]),
      remEvent("2026-07-27T09:00:00.000Z", ["NOW.Arc[2]"]), // newest — this one gets credited
    ];
    const decision = decideImplicitOk(scoreboard, NOW, 100);
    expect(decision.event?.basis).toBe("2026-07-27T09:00:00.000Z");
  });

  test("an explicit human verdict does not satisfy the dedupe (only a matching `basis` does)", () => {
    const remTs = "2026-07-27T09:00:00.000Z";
    const scoreboard = [
      remEvent(remTs, ["NOW.Arc[1]"]),
      verdictEvent("2026-07-27T10:00:00.000Z"), // explicit ok, no basis — must not dedupe the implicit credit
    ];
    const decision = decideImplicitOk(scoreboard, NOW, 100);
    expect(decision.event).not.toBeNull();
    expect(decision.event?.basis).toBe(remTs);
  });
});

describe("session-end after worktree teardown", () => {
  for (const exception of [false, true]) {
    test(exception ? "unexpected worker error queues the transcript" : "absent model queues the transcript", async () => {
      const root = mkdtempSync(join(tmpdir(), "circadian-teardown-"));
      try {
        const home = join(root, "install");
        const mind = join(home, "mind");
        const project = join(root, "project");
        const worktree = join(root, "worker");
        const transcript = join(root, "session.jsonl");
        mkdirSync(mind, { recursive: true });
        mkdirSync(project);
        const git = (...args: string[]) => {
          const r = spawnSync("git", args, { encoding: "utf8" });
          expect(r.status).toBe(0);
        };
        git("init", "-q", project);
        writeFileSync(join(project, "file"), "fixture");
        git("-C", project, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "file");
        git("-C", project, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
        git("-C", project, "worktree", "add", "-qb", "worker", worktree);
        writeFileSync(join(mind, "scopes.tsv"), `fixture\t${project}\tactive\n`);
        writeFileSync(transcript, [
          JSON.stringify({ role: "user", content: "Please investigate this fixture carefully." }),
          JSON.stringify({ role: "assistant", content: "I investigated the fixture carefully." }),
        ].join("\n") + "\n");
        if (exception) mkdirSync(join(mind, "SELF.md")); // readFileSync throws EISDIR before drafting
        const session_id = `teardown-${exception ? "exception" : "offline"}`;
        const env = { ...process.env, CIRCADIAN_HOME: home, CIRCADIAN_BUN_BIN: process.execPath,
          CIRCADIAN_LLM_BASE_URL: "http://127.0.0.1:1/v1", CIRCADIAN_LLM_FALLBACK_BASE_URL: "" };
        delete env.CIRCADIAN_SCOPE;
        delete env.CIRCADIAN_LANE;
        const run = spawnSync(process.execPath, [join(import.meta.dir, "sleep.ts")], {
          cwd: worktree, input: JSON.stringify({ session_id, transcript_path: "../session.jsonl" }),
          env, encoding: "utf8",
        });
        expect(run.status).toBe(0);
        rmSync(worktree, { recursive: true, force: true });
        const queue = join(home, "logs", "pending-sleep.jsonl");
        let entry: any;
        for (let i = 0; i < 100; i++) {
          try { entry = JSON.parse(readFileSync(queue, "utf8").trim()); break; } catch { await Bun.sleep(100); }
        }
        expect(entry).toMatchObject({ session_id, transcript_path: realpathSync(transcript), scope: "fixture", attempts: 0 });
        expect(entry.last_error).toMatch(exception ? /EISDIR/ : /LLM down:/);
        expect(readFileSync(join(home, "logs", "sleep.log"), "utf8")).toContain(exception ? "EXCEPTION" : "no valid draft");
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
});

describe("pending sleep drain self-heal", () => {
  test("dead-letters already-stuck at start without LLM; retains not-stuck failures with ratcheted attempts", () => {
    const home = mkdtempSync(join(tmpdir(), "circadian-pending-"));
    try {
      const logs = join(home, "logs");
      const staleTranscript = join(home, "stale-transcript.jsonl");
      const freshTranscript = join(home, "fresh-transcript.jsonl");
      const now = Date.now();
      const stale = {
        ts: new Date(now).toISOString(),
        session_id: "session-stale-fixture",
        transcript_path: staleTranscript,
        transcript_chars: 0,
        attempts: 4,
        last_error: "previous fixture failure",
        queued_at: new Date(now - 3 * 24 * 3_600_000).toISOString(),
      };
      const fresh = {
        ts: new Date(now).toISOString(),
        session_id: "session-fresh-fixture",
        transcript_path: freshTranscript,
        transcript_chars: 0,
        attempts: 2,
        last_error: "",
        queued_at: new Date(now).toISOString(),
      };
      const staleLine = JSON.stringify(stale);
      const freshLine = JSON.stringify(fresh);

      // Empty transcript: no user/assistant turns — empty-transcript path, no LLM.
      writeFileSync(staleTranscript, '{"type":"system","text":"no conversation turns"}\n');
      writeFileSync(freshTranscript, '{"type":"system","text":"no conversation turns"}\n');
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, "pending-sleep.jsonl"), `${staleLine}\n${freshLine}\n`);

      const run = spawnSync(process.execPath, [join(import.meta.dir, "sleep.ts"), "--drain"], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, CIRCADIAN_HOME: home },
        encoding: "utf8",
      });
      expect(run.status).toBe(0);

      const remainingLines = readFileSync(join(logs, "pending-sleep.jsonl"), "utf8").trim().split("\n");
      expect(remainingLines).toHaveLength(1);
      expect(JSON.parse(remainingLines[0])).toMatchObject({
        session_id: fresh.session_id,
        attempts: 4,
        last_error: "transcript yielded no user/assistant text",
      });

      const deadLines = readFileSync(join(logs, "pending-sleep.dead.jsonl"), "utf8").trim().split("\n");
      expect(deadLines).toEqual([staleLine]);

      const events = readFileSync(join(logs, "circadian.events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events).toContainEqual(
        expect.objectContaining({
          outcome: "degraded",
          phase: "drain-deadletter",
          session_id: stale.session_id,
          context: expect.objectContaining({
            attempts: 4,
            queued_at: stale.queued_at,
            last_error: "previous fixture failure",
            at_drain_start: true,
          }),
        })
      );
      // Stale was dead-lettered at start — no draft-failed / empty-transcript events for it.
      expect(events.filter((e) => e.session_id === stale.session_id && e.phase === "extract-transcript")).toHaveLength(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("dead-letter retention", () => {
  const home = () => mkdtempSync(join(tmpdir(), "circ-dead-letter-"));
  test("rotates only entries past the window, keeps the rest and unreadable timestamps", async () => {
    const { rotateDeadLetters, DEAD_LETTER_RETENTION_DAYS } = await import("./sleep.ts");
    const root = home();
    try {
      mkdirSync(join(root, "logs"), { recursive: true });
      const old = new Date(Date.now() - (DEAD_LETTER_RETENTION_DAYS + 5) * 86_400_000).toISOString();
      const fresh = new Date(Date.now() - 1 * 86_400_000).toISOString();
      const lines = [
        JSON.stringify({ session_id: "old", queued_at: old }),
        JSON.stringify({ session_id: "fresh", queued_at: fresh }),
        JSON.stringify({ session_id: "undated" }),
      ];
      writeFileSync(join(root, "logs", "pending-sleep.dead.jsonl"), lines.join("\n") + "\n");
      const r = rotateDeadLetters(root);
      expect(r).toEqual({ rotated: 1, kept: 2, unparseable: 0, sourceGone: 0 });
      const live = readFileSync(join(root, "logs", "pending-sleep.dead.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).session_id);
      expect(live).toEqual(["fresh", "undated"]);
      const archived = readFileSync(join(root, "logs", "pending-sleep.dead-archive.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).session_id);
      expect(archived).toEqual(["old"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("an absent archive is not a failure and rotates nothing", async () => {
    const { rotateDeadLetters } = await import("./sleep.ts");
    const root = home();
    try {
      expect(rotateDeadLetters(root)).toEqual({ rotated: 0, kept: 0, unparseable: 0, sourceGone: 0 });
      expect(existsSync(join(root, "logs", "pending-sleep.dead-archive.jsonl"))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

test("a dead letter whose transcript is gone rotates regardless of age", async () => {
  const { rotateDeadLetters } = await import("./sleep.ts");
  const root = mkdtempSync(join(tmpdir(), "circ-dead-gone-"));
  try {
    mkdirSync(join(root, "logs"), { recursive: true });
    const fresh = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const present = join(root, "still-here.jsonl");
    writeFileSync(present, "{}\n");
    writeFileSync(join(root, "logs", "pending-sleep.dead.jsonl"), [
      JSON.stringify({ session_id: "gone", queued_at: fresh, transcript_path: join(root, "vanished.jsonl") }),
      JSON.stringify({ session_id: "replayable", queued_at: fresh, transcript_path: present }),
    ].join("\n") + "\n");
    const r = rotateDeadLetters(root);
    expect(r).toEqual({ rotated: 1, kept: 1, unparseable: 0, sourceGone: 1 });
    const live = readFileSync(join(root, "logs", "pending-sleep.dead.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).session_id);
    expect(live).toEqual(["replayable"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
