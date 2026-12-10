// circadian-turn.ts — Pi extension: per-turn recall (expand → collapse).
//
// Pi-only lab for turn.ts. Separate from circadian-mind.ts so it can be
// switched on, measured and removed without touching wake/graze/sleep.
//
// Modes (CIRCADIAN_TURN_MODE):
//   shadow (default)  recall runs in the background on every user message.
//                     Nothing is added to the model's context and the reply
//                     never waits on it. The would-be packet and every stage
//                     timing go to logs/turn.jsonl; the footer shows the last
//                     timing.
//                     Every picker in CIRCADIAN_TURN_PICKERS runs on the same
//                     candidates so they can be compared; a few new turns are
//                     embedded afterwards so the vector index keeps up.
//   inject            recall runs before the reply, up to
//                     CIRCADIAN_TURN_BUDGET_MS (default 4000), with the one
//                     picker in CIRCADIAN_TURN_PICKER (default raw). A packet
//                     that arrives in time is added as a message; a late one
//                     is logged and dropped. The wait is itself measured.
//
// Install (M5 Pi only, the lab): add this file's absolute path to "extensions"
// in ~/.pi/agent/settings.json. Remove the entry to uninstall.
//   off               the extension does nothing.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isDroneOpening } from "./provenance.ts";
import { signalLiveTurn } from "./turn-live.ts";
import { catchUp, runTurn } from "./turn.ts";
import { messageText, type Lane } from "./turnlog.ts";

const MODE = (process.env.CIRCADIAN_TURN_MODE || "shadow") as "shadow" | "inject" | "off";
const BUDGET_MS = Number(process.env.CIRCADIAN_TURN_BUDGET_MS || 4000);

function sessionView(ctx: any): { previous: string; lane: Lane } {
  let previous = "";
  let lane: Lane = "unknown";
  try {
    const entries = ctx.sessionManager.getEntries() as any[];
    for (const e of entries) {
      if (e.type === "message" && e.message?.role === "user") { lane = isDroneOpening(messageText(e.message)) ? "worker" : "operator"; break; }
    }
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.type === "message" && e.message?.role === "assistant") { const t = messageText(e.message); if (t) { previous = t; break; } }
    }
  } catch { /* recorded as lane unknown */ }
  return { previous, lane };
}

export default function circadianTurn(pi: ExtensionAPI) {
  if (MODE === "off") return;
  let inflight = false;
  pi.on("turn_end", async () => { signalLiveTurn(); });

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    if (event.messageType !== "user" || !event.prompt) return;
    signalLiveTurn();
    const view = sessionView(ctx);
    const sm = ctx.sessionManager;
    const input = {
      prompt: String(event.prompt),
      previous: view.previous,
      lane: view.lane,
      session: sm.getSessionId?.(),
      sessionFile: sm.getSessionFile?.(),
      cwd: ctx.cwd,
      mode: MODE,
      harness: "pi",
    } as const;
    // A shadow recall can finish after this ctx's session has ended or been replaced (pi -p exits, /new, /reload). Pi then
    // throws "extension ctx is stale" on any use of it; the footer update is skipped instead of crashing Pi.
    const status = (text: string) => { try { if (ctx.hasUI) ctx.ui.setStatus("circadian-turn", text); } catch { /* stale ctx */ } };

    if (MODE === "shadow") {
      // One recall at a time per Pi process: a slow model must not pile up.
      if (inflight) return;
      inflight = true;
      status("recall… (shadow)");
      runTurn(input)
        .then(({ record }) => status(`recall ${Math.round(record.spans.total_ms)}ms · ${record.picks.map((p) => `${p.picker} ${p.ok ? p.picked.length : "✗"}`).join(" ")} · ${record.outcome} (shadow)`))
        .catch(() => status("recall failed (shadow)"))
        .finally(() => { inflight = false; signalLiveTurn(); });
      return;
    }

    const t = performance.now();
    const job = runTurn(input).finally(signalLiveTurn);
    const timedOut = Symbol("timeout");
    const r = await Promise.race([job, new Promise<typeof timedOut>((res) => setTimeout(() => res(timedOut), BUDGET_MS))]);
    const waited = Math.round(performance.now() - t);
    if (r === timedOut) { status(`recall over budget ${BUDGET_MS}ms, skipped`); return; }
    status(`recall ${waited}ms · ${r.record.packet.items} items`);
    void catchUp().catch(() => {});
    if (!r.packet) return;
    return { message: { customType: "circadian-turn", content: r.packet, display: true } };
  });
}
