// status.test.ts — the R7 fitness streak (docs/POPULATION-MEMORY.md §7 R7)
// and the population vitals segment (popmem WS-D). Pure logic tested over
// in-memory fixtures; the --line CLI's obs-silence property tested
// end-to-end via a sandboxed CIRCADIAN_HOME subprocess (no mind interaction,
// no mocking of the code under test).
import { describe, test, expect, afterEach } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { tmpdir } from "os";
import { spawnSync } from "child_process";
import { spawn } from "child_process";
import { computeVerdictStreak, populationVitalsSegment, type ScoreEvent, type PopulationVitalsSnapshot } from "./status.ts";
import { spoolPath, writeSpool } from "./wake-parts.ts";
import { wakeNotice, payloadScope, WAKE_NOT_DELIVERED } from "./wake-notice.ts";
import { WAKE_PARTS } from "./wake-payload.ts";

const BUN_BIN = process.execPath;
const STATUS_SCRIPT = path.join(import.meta.dir, "status.ts");

const dirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(tmpdir(), "status-test-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* already gone */
    }
  }
});

function runStatusLine(circadianHome: string, input = "", args: string[] = [], extraEnv: Record<string, string> = {}): { status: number | null; stdout: string } {
  const r = spawnSync(BUN_BIN, [STATUS_SCRIPT, "--line", ...args], {
    env: { ...process.env, CIRCADIAN_HOME: circadianHome, ...extraEnv },
    input,
    encoding: "utf8",
  });
  return { status: r.status, stdout: r.stdout ?? "" };
}

function wake(ts: string): ScoreEvent {
  return { ts, type: "wake", worldview_tokens: 1000 };
}
function explicitOk(ts: string): ScoreEvent {
  return { ts, type: "verdict", worldview_tokens: 1000, greeting_verdict: "ok" };
}
function explicitBad(ts: string): ScoreEvent {
  return { ts, type: "verdict", worldview_tokens: 1000, greeting_verdict: "bad", reason: "test" };
}
function implicitOk(ts: string, basis: string): ScoreEvent {
  return { ts, type: "verdict", worldview_tokens: 1000, greeting_verdict: "ok", source: "propagation", basis };
}
function rem(ts: string, propagated: string[]): ScoreEvent {
  return { ts, type: "rem", worldview_tokens: 1000, propagated };
}

// One wake per day — windows are exactly one day wide, easy to reason about.
const W = [
  "2026-07-01T00:00:00.000Z",
  "2026-07-02T00:00:00.000Z",
  "2026-07-03T00:00:00.000Z",
  "2026-07-04T00:00:00.000Z",
  "2026-07-05T00:00:00.000Z",
  "2026-07-06T00:00:00.000Z",
];

describe("computeVerdictStreak", () => {
  test("fewer than 2 wake events => no closed window exists yet", () => {
    expect(computeVerdictStreak([])).toEqual({ kind: "none", count: 0, killSwitch: false });
    expect(computeVerdictStreak([wake(W[0])])).toEqual({ kind: "none", count: 0, killSwitch: false });
  });

  test("the open window (since the last wake) is excluded — a fresh wake with no verdict yet is not a bad window", () => {
    // Only 2 wakes => exactly 1 closed window [W0,W1), which is ok.
    const events = [wake(W[0]), wake(W[1]), explicitOk("2026-07-01T12:00:00.000Z")];
    expect(computeVerdictStreak(events)).toEqual({ kind: "ok", count: 1, killSwitch: false });
  });

  test("every closed window ok => ok streak spans all of them", () => {
    const events = [
      wake(W[0]), wake(W[1]), wake(W[2]), wake(W[3]), wake(W[4]), wake(W[5]),
      explicitOk("2026-07-01T12:00:00.000Z"),
      explicitOk("2026-07-02T12:00:00.000Z"),
      explicitOk("2026-07-03T12:00:00.000Z"),
      explicitOk("2026-07-04T12:00:00.000Z"),
      explicitOk("2026-07-05T12:00:00.000Z"),
    ];
    expect(computeVerdictStreak(events)).toEqual({ kind: "ok", count: 5, killSwitch: false });
  });

  test("explicit bad counts DOUBLE — 4 explicit-bad windows (no rem judgment at all) trips the 7-window kill switch", () => {
    // No rem events anywhere in this fixture, so the 3 unverdicted windows
    // are UNSCORED (never judged) and excluded from the walk entirely — only
    // explicit-bad windows are scored here, each weighing double.
    const events = [
      wake(W[0]), wake(W[1]), wake(W[2]), wake(W[3]), wake(W[4]), wake(W[5]),
      explicitBad("2026-07-01T12:00:00.000Z"), // window [W0,W1)
      explicitBad("2026-07-02T12:00:00.000Z"), // window [W1,W2)
      explicitBad("2026-07-03T12:00:00.000Z"), // window [W2,W3)
      explicitBad("2026-07-04T12:00:00.000Z"), // window [W3,W4)
      // window [W4,W5) carries no verdict and no rem event — unscored
    ];
    // newest-first over SCORED windows only: bad(2)+bad(2)+bad(2)+bad(2) = 8 >= 7
    expect(computeVerdictStreak(events)).toEqual({ kind: "bad", count: 8, killSwitch: true });
  });

  test("below the weighted threshold, the kill switch stays off", () => {
    const events = [
      wake(W[0]), wake(W[1]), wake(W[2]), wake(W[3]),
      explicitBad("2026-07-02T12:00:00.000Z"), // window [W1,W2)
      explicitBad("2026-07-01T12:00:00.000Z"), // window [W0,W1)
      // window [W2,W3) carries no verdict and no rem event — unscored
    ];
    // bad(2) + bad(2) = 4 < 7
    expect(computeVerdictStreak(events)).toEqual({ kind: "bad", count: 4, killSwitch: false });
  });

  test("an implicit ok is attributed by its rem `basis`, not by its own (much later) ts, and breaks a bad run", () => {
    const events = [
      wake(W[0]), wake(W[1]), wake(W[2]), wake(W[3]),
      explicitBad("2026-07-02T12:00:00.000Z"), // window [W1,W2)
      // The rem event that judged window [W2,W3) ran at 07-03T06:00; the
      // implicit ok verdict for it is only appended much later, at some
      // subsequent SLEEP (ts far in the future) — attribution must follow
      // the basis ts, not the verdict's own ts, or this credit would land
      // in the wrong (or no) window.
      implicitOk("2026-08-15T00:00:00.000Z", "2026-07-03T06:00:00.000Z"),
    ];
    const streak = computeVerdictStreak(events);
    expect(streak.kind).toBe("ok");
    expect(streak.count).toBe(1); // only the newest window [W2,W3) is ok; [W1,W2) is bad, stopping the run
  });

  test("explicit and implicit ok verdicts combine to extend one streak", () => {
    const events = [
      wake(W[0]), wake(W[1]), wake(W[2]), wake(W[3]),
      explicitOk("2026-07-02T12:00:00.000Z"), // window [W1,W2)
      implicitOk("2026-08-01T00:00:00.000Z", "2026-07-03T06:00:00.000Z"), // basis lands in window [W2,W3)
    ];
    expect(computeVerdictStreak(events)).toEqual({ kind: "ok", count: 2, killSwitch: false });
  });

  test("no verdicts and no rem events at all => every window is unscored (never judged), not a bad streak", () => {
    const events = [wake(W[0]), wake(W[1]), wake(W[2])];
    expect(computeVerdictStreak(events)).toEqual({ kind: "none", count: 0, killSwitch: false });
  });

  test("R7 raw propagation: a rem event with a greeting-sourced address credits its window ok with NO verdict row at all", () => {
    const events = [
      wake(W[0]), wake(W[1]),
      rem("2026-07-01T12:00:00.000Z", ["NOW.Arc[0]"]), // window [W0,W1) — no verdict row exists
    ];
    expect(computeVerdictStreak(events)).toEqual({ kind: "ok", count: 1, killSwitch: false });
  });

  test("a rem event with only non-greeting propagation (e.g. SELF.Doctrine) does NOT credit the window", () => {
    const events = [
      wake(W[0]), wake(W[1]),
      rem("2026-07-01T12:00:00.000Z", ["SELF.Doctrine[1]"]),
    ];
    expect(computeVerdictStreak(events)).toEqual({ kind: "bad", count: 1, killSwitch: false });
  });

  test("explicit bad OVERRIDES propagation credit for its own window — precedence: a human saying bad outranks ambient motion", () => {
    const events = [
      wake(W[0]), wake(W[1]),
      rem("2026-07-01T06:00:00.000Z", ["NOW.FlightPlan[2]"]),
      explicitBad("2026-07-01T12:00:00.000Z"), // same window [W0,W1)
    ];
    // Without the override this would read "ok" (propagation is not zero);
    // the DECIDED precedence makes it bad, and still weighted double (the
    // single closed window weighs 2, below the killSwitch threshold of 7).
    expect(computeVerdictStreak(events)).toEqual({ kind: "bad", count: 2, killSwitch: false });
  });

  test("200 quiet historical windows + 2 greeting-sourced rem events => 2 credited JUDGMENTS, not 202 windows", () => {
    // THE unit test for the granularity: how many wake windows a judgment's
    // span happens to cover is irrelevant to the streak. Two REM runs judged
    // two greetings; that is a count of 2 however many panes woke up in
    // between (audit 2026-08-14 §P0-1 — the fanout is what turned one quiet
    // fleet day into "bad×905" against a threshold of 7).
    const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
    const manyWakes: ScoreEvent[] = [];
    for (let i = 0; i < 203; i++) {
      manyWakes.push(wake(new Date(baseMs + i * 86_400_000).toISOString()));
    }
    const lastWakeMs = baseMs + 202 * 86_400_000;
    const events: ScoreEvent[] = [
      ...manyWakes,
      rem(new Date(lastWakeMs - 36 * 3_600_000).toISOString(), ["NOW.LiveTensions[1]"]), // first rem ever
      rem(new Date(lastWakeMs - 12 * 3_600_000).toISOString(), ["NOW.Arc[0]"]),
    ];
    const streak = computeVerdictStreak(events);
    expect(streak.kind).toBe("ok");
    expect(streak.count).toBe(2);
    expect(streak.killSwitch).toBe(false);
  });

  test("one judgment is ONE unit however many wake windows its span covers", () => {
    // 5 wakes => 4 windows; a single rem event whose span covers all 4.
    const events = [
      wake(W[0]), wake(W[1]), wake(W[2]), wake(W[3]), wake(W[4]),
      rem("2026-07-04T12:00:00.000Z", ["NOW.Arc[1]"]),
    ];
    expect(computeVerdictStreak(events)).toEqual({ kind: "ok", count: 1, killSwitch: false });
  });

  test("a judgment with NO greeting-sourced propagation is ONE zero-credit unit, not one per window", () => {
    const events = [
      wake(W[0]), wake(W[1]), wake(W[2]), wake(W[3]),
      rem("2026-07-03T12:00:00.000Z", ["SELF.Doctrine[2]"]), // it looked, and found no greeting motion
    ];
    expect(computeVerdictStreak(events)).toEqual({ kind: "bad", count: 1, killSwitch: false });
  });

  test("a rem event with propagated:[] is NOT a judgment — absence of observation never scores", () => {
    // The live defect: rem-popmem writes `propagated: []` when the judgment
    // phase was skipped, and when its LLM call failed or was truncated. Those
    // rows must not extend a bad streak. Ten of them in a row cannot arm a
    // trigger that requires seven observed failures.
    const wakes: ScoreEvent[] = [];
    const rems: ScoreEvent[] = [];
    const baseMs = Date.parse("2026-04-01T00:00:00.000Z");
    for (let i = 0; i < 11; i++) wakes.push(wake(new Date(baseMs + i * 86_400_000).toISOString()));
    for (let i = 0; i < 10; i++) rems.push(rem(new Date(baseMs + i * 86_400_000 + 3_600_000).toISOString(), []));
    expect(computeVerdictStreak([...wakes, ...rems])).toEqual({ kind: "none", count: 0, killSwitch: false });
  });

  test("`judged: true` with an empty propagated array IS an observed zero and does score", () => {
    // The forward path: once rem-popmem stamps provenance, an honest
    // "I looked and found nothing" counts against the streak exactly as R7
    // intends — 7 of them arm the kill switch.
    const wakes: ScoreEvent[] = [];
    const rems: ScoreEvent[] = [];
    const baseMs = Date.parse("2026-05-01T00:00:00.000Z");
    for (let i = 0; i < 8; i++) wakes.push(wake(new Date(baseMs + i * 86_400_000).toISOString()));
    for (let i = 0; i < 7; i++) {
      rems.push({ ...rem(new Date(baseMs + i * 86_400_000 + 3_600_000).toISOString(), []), judged: true });
    }
    expect(computeVerdictStreak([...wakes, ...rems])).toEqual({ kind: "bad", count: 7, killSwitch: true });
  });

  test("`judged: false` overrides a non-empty propagated array — written provenance wins", () => {
    const events: ScoreEvent[] = [
      wake(W[0]), wake(W[1]),
      { ...rem("2026-07-01T12:00:00.000Z", ["NOW.Arc[0]"]), judged: false },
    ];
    expect(computeVerdictStreak(events)).toEqual({ kind: "none", count: 0, killSwitch: false });
  });

  test("a human --greet-bad after the last judgment still scores, as its own unit", () => {
    // A verdict no judgment can claim must never be dropped: the human is an
    // observer even when the machine did not run.
    const events: ScoreEvent[] = [
      wake(W[0]), wake(W[1]), wake(W[2]), wake(W[3]),
      rem("2026-07-01T12:00:00.000Z", ["NOW.Arc[0]"]), // judged + credited, window [W0,W1)
      explicitBad("2026-07-03T12:00:00.000Z"), // window [W2,W3), newer than every judgment
    ];
    expect(computeVerdictStreak(events)).toEqual({ kind: "bad", count: 2, killSwitch: false });
  });

  test("many unjudged trailing windows (newer than the last rem event) are unscored — no bad streak growth from them", () => {
    // A single old greeting-sourced rem event judges only its own early
    // window ok; many subsequent wake-to-wake windows follow with NO further
    // rem event at all — those trailing windows must not read as a growing
    // bad streak (the live defect this fix removes).
    const baseMs = Date.parse("2026-02-01T00:00:00.000Z");
    const wakes: ScoreEvent[] = [];
    for (let i = 0; i < 10; i++) {
      wakes.push(wake(new Date(baseMs + i * 3_600_000).toISOString())); // 10 wakes, hourly => 9 windows
    }
    const events: ScoreEvent[] = [
      ...wakes,
      rem(new Date(baseMs + 1_800_000).toISOString(), ["NOW.FlightPlan[1]"]), // inside window [0,1) only
      // windows [1,2) .. [8,9) (8 of them) follow with no rem event at all
    ];
    const streak = computeVerdictStreak(events);
    // only window [0,1) is scored (this rem's span has no predecessor, but
    // it lands before window [1,2) even starts, so it covers window [0,1)
    // alone); the 8 trailing windows are unscored, not bad.
    expect(streak).toEqual({ kind: "ok", count: 1, killSwitch: false });
  });

  test("mixed shape: old judged-ok spans + an unjudged tail => ok streak, no kill switch", () => {
    const baseMs = Date.parse("2026-03-01T00:00:00.000Z");
    const wakes: ScoreEvent[] = [];
    for (let i = 0; i < 12; i++) {
      wakes.push(wake(new Date(baseMs + i * 3_600_000).toISOString()));
    }
    const events: ScoreEvent[] = [
      ...wakes,
      // Two consecutive greeting-sourced rem events cover windows [0,1)..[3,4)
      // (first has no predecessor, so its span reaches back to the start).
      rem(new Date(baseMs + 1 * 3_600_000 + 1_800_000).toISOString(), ["NOW.Arc[1]"]), // window [1,2)
      rem(new Date(baseMs + 3 * 3_600_000 + 1_800_000).toISOString(), ["NOW.LiveTensions[2]"]), // window [3,4)
      // windows [4,5) .. [10,11) (7 of them): no rem, no verdict — unjudged tail
    ];
    const streak = computeVerdictStreak(events);
    expect(streak.kind).toBe("ok");
    expect(streak.count).toBe(2); // the 2 credited judgments; the tail is silent, not bad
    expect(streak.killSwitch).toBe(false);
  });

  test("the live 2026-08-14 scoreboard shape reads ok, not bad×905", () => {
    // Regression pinned to the real ledger that armed the kill switch: 943
    // fleet wakes, 8 rem events of which 4 carry no propagation at all
    // (skipped/failed/truncated judgments) and 2 of the remaining 4 are
    // greeting-sourced, plus 2 implicit ok verdicts attributed by basis.
    const baseMs = Date.parse("2026-08-11T15:00:00.000Z");
    const wakes: ScoreEvent[] = [];
    for (let i = 0; i < 943; i++) wakes.push(wake(new Date(baseMs + i * 300_000).toISOString()));
    const remTs = [0, 1, 2, 3, 4, 5].map((i) => new Date(baseMs + (i + 1) * 40 * 300_000).toISOString());
    const events: ScoreEvent[] = [
      ...wakes,
      rem(remTs[0], ["SELF.Doctrine[1]"]), // judged, no greeting motion
      rem(remTs[1], ["NOW.Arc[1]"]), // judged + greeting-sourced
      rem(remTs[2], []), // never judged
      rem(remTs[3], []), // never judged
      rem(remTs[4], ["NOW.FlightPlan[1]"]), // judged + greeting-sourced
      rem(remTs[5], []), // never judged
      implicitOk(new Date(baseMs + 900 * 300_000).toISOString(), remTs[1]),
      implicitOk(new Date(baseMs + 940 * 300_000).toISOString(), remTs[4]),
    ];
    const streak = computeVerdictStreak(events);
    expect(streak.kind).toBe("ok");
    expect(streak.killSwitch).toBe(false);
  });
});

// ---------------------------------------------------------------------
// populationVitalsSegment — pure render of the popmem vitals strip segment
// ---------------------------------------------------------------------
describe("populationVitalsSegment", () => {
  const NOW = "2026-07-27T12:00:00.000Z";

  function snapshot(overrides: Partial<PopulationVitalsSnapshot> = {}): PopulationVitalsSnapshot {
    return { ts: "2026-07-27T06:00:00.000Z", src_loc: 500, population: 41, top_weight: 6.2, sank_below_floor: [], ...overrides };
  }

  test("absent snapshot => no segment", () => {
    expect(populationVitalsSegment(null, NOW)).toBeNull();
  });

  test("fresh snapshot renders population and top weight", () => {
    expect(populationVitalsSegment(snapshot(), NOW)).toBe("pop 41 (top 6.2)");
  });

  test("non-empty sank_below_floor appends the ↓K sank marker", () => {
    expect(populationVitalsSegment(snapshot({ sank_below_floor: ["a1", "b2", "c3"] }), NOW)).toBe("pop 41 (top 6.2) ↓3 sank");
  });

  test("empty sank_below_floor omits the sank marker entirely", () => {
    expect(populationVitalsSegment(snapshot({ sank_below_floor: [] }), NOW)).not.toContain("sank");
  });

  test("a snapshot older than 36h renders `pop stale` instead of the real numbers", () => {
    const old = snapshot({ ts: "2026-07-25T23:00:00.000Z" }); // 37h before NOW
    expect(populationVitalsSegment(old, NOW)).toBe("pop stale");
  });

  test("a snapshot exactly at the 36h boundary is NOT stale", () => {
    const boundary = snapshot({ ts: "2026-07-26T00:00:00.000Z" }); // exactly 36h before NOW
    expect(populationVitalsSegment(boundary, NOW)).toBe("pop 41 (top 6.2)");
  });

  test("an unparseable ts renders `pop stale` (degradation must stay visible, never crash)", () => {
    expect(populationVitalsSegment(snapshot({ ts: "not-a-date" }), NOW)).toBe("pop stale");
  });
});

// ---------------------------------------------------------------------
// --line CLI, sandboxed: population segment presence/absence + the
// obs-silence property (Law 9's one deliberate exception — see the module
// header comment in status.ts).
// ---------------------------------------------------------------------
describe("status.ts --line CLI — sandboxed", () => {
  function seedMind(home: string) {
    const mindDir = path.join(home, "mind");
    fs.mkdirSync(mindDir, { recursive: true });
    fs.writeFileSync(path.join(mindDir, "SELF.md"), "# SELF\n");
    fs.writeFileSync(path.join(mindDir, "scoreboard.jsonl"), "");
  }

  test("no logs/.population-vitals.json => no pop segment in the line", () => {
    const home = tmpDir();
    seedMind(home);
    const { status, stdout } = runStatusLine(home);
    expect(status).toBe(0);
    expect(stdout).not.toContain("pop ");
  });

  test("a fresh logs/.population-vitals.json snapshot => the pop segment appears in the rendered line", () => {
    const home = tmpDir();
    seedMind(home);
    const logsDir = path.join(home, "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const snap: PopulationVitalsSnapshot = {
      ts: new Date().toISOString(),
      src_loc: 500,
      population: 41,
      top_weight: 6.2,
      sank_below_floor: ["a1"],
    };
    fs.writeFileSync(path.join(logsDir, ".population-vitals.json"), JSON.stringify(snap));
    const { status, stdout } = runStatusLine(home);
    expect(status).toBe(0);
    expect(stdout).toContain("pop 41 (top 6.2) ↓1 sank");
  });

  test("a rem-popmem scoreboard event with stacked/bumped shows both in the rem segment", () => {
    const home = tmpDir();
    seedMind(home);
    const remEvent: ScoreEvent = {
      ts: new Date().toISOString(),
      type: "rem",
      worldview_tokens: 1000,
      propagated: ["SELF.Doctrine[1]"],
      composted: [],
      stacked: 3,
      bumped: 5,
    };
    fs.writeFileSync(path.join(home, "mind", "scoreboard.jsonl"), JSON.stringify(remEvent) + "\n");
    const { status, stdout } = runStatusLine(home);
    expect(status).toBe(0);
    expect(stdout).toContain("rem 1 today (1 propagated, stacked 3, bumped 5)");
  });

  test("a pre-switchover v1 rem event (no stacked/bumped fields) keeps the old propagated-only phrasing", () => {
    const home = tmpDir();
    seedMind(home);
    const remEvent: ScoreEvent = {
      ts: new Date().toISOString(),
      type: "rem",
      worldview_tokens: 1000,
      propagated: ["SELF.Doctrine[1]", "SELF.Doctrine[2]"],
      composted: [],
    };
    fs.writeFileSync(path.join(home, "mind", "scoreboard.jsonl"), JSON.stringify(remEvent) + "\n");
    const { status, stdout } = runStatusLine(home);
    expect(status).toBe(0);
    expect(stdout).toContain("rem 1 today (2 propagated)");
    expect(stdout).not.toContain("stacked");
  });

  test("--line never appends to logs/circadian.events.jsonl — obs-silent by design (Law 9's one exception)", () => {
    const home = tmpDir();
    seedMind(home);
    const eventsLogPath = path.join(home, "logs", "circadian.events.jsonl");
    fs.mkdirSync(path.dirname(eventsLogPath), { recursive: true });
    fs.writeFileSync(eventsLogPath, ""); // pre-exists, empty — the byte-unchanged baseline
    const before = fs.readFileSync(eventsLogPath, "utf8");

    const { status } = runStatusLine(home);
    expect(status).toBe(0);

    const after = fs.readFileSync(eventsLogPath, "utf8");
    expect(after).toBe(before);
  });
});

// ---------------------------------------------------------------------
// The wake notice (brief 22): as a Claude Code SessionStart hook, --line
// prints the operator's notice (systemMessage) and the unchanged strip
// (additionalContext); every other --line call prints what it always did.
// Real subprocesses against a sandboxed CIRCADIAN_HOME and a real spool.
// ---------------------------------------------------------------------
describe("wakeNotice (pure)", () => {
  const strip = "circadian · wake 0m ago · self 10/6000 · rem 0 today";

  test("a delivered wake names scope and parts, then the strip without its leading `circadian · `", () => {
    expect(wakeNotice({ scope: "arc", parts: 3 }, strip)).toBe(
      "circadian · memory loaded · scope arc · 3 of 3 parts · wake 0m ago · self 10/6000 · rem 0 today",
    );
  });

  test("a spool with no scope (written before scopes were spooled) says `scope unknown`", () => {
    expect(wakeNotice({ parts: 1 }, strip)).toStartWith("circadian · memory loaded · scope unknown · 1 of 1 parts · wake");
  });

  test("more parts than hook slots: only WAKE_PARTS arrive whole, and the count says so", () => {
    expect(wakeNotice({ scope: "arc", parts: WAKE_PARTS + 1 }, strip)).toContain(`· ${WAKE_PARTS} of ${WAKE_PARTS + 1} parts ·`);
  });

  test("no wake is the loud line, whatever the strip", () => {
    expect(wakeNotice(null, strip)).toBe("circadian · WAKE NOT DELIVERED this session · see logs/circadian.events.jsonl");
    expect(WAKE_NOT_DELIVERED).toBe(wakeNotice(null, ""));
  });

  test("payloadScope reads the scope marker's own line, and only that", () => {
    expect(payloadScope("Resolved scope: circadian\nNext move: land it")).toBe("circadian");
    // The operator wake leads with the letter, so the marker is not the first
    // line — but it must still be a whole line, never a phrase inside prose.
    expect(payloadScope("Next move: x\nResolved scope: arc")).toBe("arc");
    expect(payloadScope("We wrote Resolved scope: arc in the letter")).toBeUndefined();
    expect(payloadScope("Resolved scope: arc because it is local")).toBeUndefined();
  });
});

describe("status.ts --line as a SessionStart hook — sandboxed", () => {
  function seedMind(home: string) {
    fs.mkdirSync(path.join(home, "mind"), { recursive: true });
    fs.writeFileSync(path.join(home, "mind", "SELF.md"), "# SELF\n");
    fs.writeFileSync(path.join(home, "mind", "scoreboard.jsonl"), "");
  }
  const sessionStart = (sid: string) => JSON.stringify({ session_id: sid, hook_event_name: "SessionStart", source: "startup" });
  const statusLineEvent = (sid: string) => JSON.stringify({ session_id: sid, model: { id: "m" }, workspace: { current_dir: "/" } });
  const fast = { CIRCADIAN_NOTICE_WAIT_MS: "300" };

  function parseHookOutput(stdout: string) {
    const lines = stdout.trim().split("\n");
    expect(lines.length).toBe(1); // one JSON object on one line
    return JSON.parse(lines[0]) as { systemMessage: string; hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  }

  test("this session's spool found: systemMessage is the loaded notice, additionalContext is today's strip unchanged", () => {
    const home = tmpDir();
    seedMind(home);
    writeSpool(spoolPath(home, "sess-1"), ["part 1", "part 2", "part 3"], Date.now(), "arc");
    const { status, stdout } = runStatusLine(home, sessionStart("sess-1"));
    expect(status).toBe(0);
    const out = parseHookOutput(stdout);
    // The strip exactly as the statusLine renders it for the same session.
    const strip = runStatusLine(home, statusLineEvent("sess-1")).stdout.trim();
    expect(strip).toStartWith("circadian · ");
    expect(out.hookSpecificOutput).toEqual({ hookEventName: "SessionStart", additionalContext: strip });
    expect(out.systemMessage).toBe(`circadian · memory loaded · scope arc · 3 of 3 parts · ${strip.slice("circadian · ".length)}`);
  });

  test("a spool without a scope field still counts as delivered: `scope unknown`", () => {
    const home = tmpDir();
    seedMind(home);
    const p = spoolPath(home, "sess-old");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ written_at: Date.now(), outputs: ["whole wake"] }));
    const out = parseHookOutput(runStatusLine(home, sessionStart("sess-old")).stdout);
    expect(out.systemMessage).toStartWith("circadian · memory loaded · scope unknown · 1 of 1 parts · ");
  });

  test("no spool for this session: the loud line, still exit 0, strip still carried", () => {
    const home = tmpDir();
    seedMind(home);
    writeSpool(spoolPath(home, "someone-else"), ["x"], Date.now(), "arc");
    const { status, stdout } = runStatusLine(home, sessionStart("sess-none"), [], fast);
    expect(status).toBe(0);
    const out = parseHookOutput(stdout);
    expect(out.systemMessage).toBe("circadian · WAKE NOT DELIVERED this session · see logs/circadian.events.jsonl");
    expect(out.hookSpecificOutput.additionalContext).toStartWith("circadian · ");
  });

  test("an earlier wake's spool for the same session (resume) is not this wake", () => {
    const home = tmpDir();
    seedMind(home);
    writeSpool(spoolPath(home, "sess-resumed"), ["stale"], Date.now() - 60_000, "arc");
    const out = parseHookOutput(runStatusLine(home, sessionStart("sess-resumed"), [], fast).stdout);
    expect(out.systemMessage).toBe(WAKE_NOT_DELIVERED);
  });

  test("the hooks run in parallel: a spool part 1 publishes after the notice starts waiting is still found", async () => {
    const home = tmpDir();
    seedMind(home);
    const child = spawn(BUN_BIN, [STATUS_SCRIPT, "--line"], {
      env: { ...process.env, CIRCADIAN_HOME: home, CIRCADIAN_NOTICE_WAIT_MS: "5000" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout!.on("data", (d) => (stdout += d));
    child.stdin!.end(sessionStart("sess-late"));
    await Bun.sleep(700);
    writeSpool(spoolPath(home, "sess-late"), ["a", "b"], Date.now(), "concierge");
    const code = await new Promise<number | null>((done) => child.on("close", done));
    expect(code).toBe(0);
    expect(parseHookOutput(stdout).systemMessage).toStartWith("circadian · memory loaded · scope concierge · 2 of 2 parts · ");
  }, 15000);

  test("statusLine JSON (no hook_event_name) prints the plain strip, not JSON", () => {
    const home = tmpDir();
    seedMind(home);
    writeSpool(spoolPath(home, "sess-sl"), ["x"], Date.now(), "arc");
    const { status, stdout } = runStatusLine(home, statusLineEvent("sess-sl"));
    expect(status).toBe(0);
    expect(stdout).toMatch(/^circadian · [^\n]*\n$/);
    expect(stdout).toContain("graze 0"); // the session's segments, as before
    expect(stdout).not.toContain("memory loaded");
  });

  test("no stdin prints the plain strip, not JSON", () => {
    const home = tmpDir();
    seedMind(home);
    const { stdout } = runStatusLine(home, "");
    expect(stdout).toMatch(/^circadian · [^\n]*\n$/);
  });

  test("--write-cache is unchanged even when fed a SessionStart event: strip to logs/.statusline, nothing on stdout", () => {
    const home = tmpDir();
    seedMind(home);
    writeSpool(spoolPath(home, "sess-wc"), ["x"], Date.now(), "arc");
    const { status, stdout } = runStatusLine(home, sessionStart("sess-wc"), ["--write-cache"], fast);
    expect(status).toBe(0);
    expect(stdout).toBe("");
    const cached = fs.readFileSync(path.join(home, "logs", ".statusline"), "utf8");
    expect(cached).toMatch(/^circadian · [^\n]*\n$/);
    expect(cached).not.toContain("memory loaded");
  });

  test("the SessionStart notice is obs-silent too", () => {
    const home = tmpDir();
    seedMind(home);
    const log = path.join(home, "logs", "circadian.events.jsonl");
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, "");
    runStatusLine(home, sessionStart("sess-quiet"), [], fast);
    expect(fs.readFileSync(log, "utf8")).toBe("");
  });
});

describe("wake.ts + status.ts --line, started together like Claude Code's SessionStart hooks", () => {
  test("the notice names the scope wake resolved and the parts wake spooled", async () => {
    const home = tmpDir();
    const mind = path.join(home, "mind"), project = path.join(home, "project");
    fs.cpSync(path.join(import.meta.dir, "..", "templates"), mind, { recursive: true });
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(mind, "scopes.tsv"), `proj\t${project}\tactive\n`);
    fs.writeFileSync(path.join(mind, "scoreboard.jsonl"), JSON.stringify({ type: "wake", ts: new Date().toISOString(), scope: "proj" }) + "\n");
    const env: Record<string, string> = { ...(process.env as Record<string, string>), HOME: home, CIRCADIAN_HOME: home,
      CIRCADIAN_BUN_BIN: fs.existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true", CIRCADIAN_INVOCATION_LEDGER: "off" };
    for (const k of ["CIRCADIAN_ROLE", "CIRCADIAN_SCOPE", "CIRCADIAN_LANE", "CIRCADIAN_INTERNAL", "CIRCADIAN_SESSION"]) delete env[k];
    const event = JSON.stringify({ session_id: "sess-e2e", hook_event_name: "SessionStart", source: "startup", cwd: project });
    const run = (args: string[]) => new Promise<string>((done, failed) => {
      const child = spawn(BUN_BIN, args, { cwd: project, env, stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      child.stdout!.on("data", (d) => (out += d));
      child.on("error", failed);
      child.on("close", () => done(out));
      child.stdin!.end(event);
    });
    const [notice] = await Promise.all([run([STATUS_SCRIPT, "--line"]), run([path.join(import.meta.dir, "wake.ts")])]);
    const spool = JSON.parse(fs.readFileSync(spoolPath(home, "sess-e2e"), "utf8"));
    expect(spool.scope).toBe("proj");
    const n = spool.outputs.length;
    expect(JSON.parse(notice).systemMessage).toStartWith(`circadian · memory loaded · scope proj · ${n} of ${n} parts · wake `);
  }, 30000);
});
