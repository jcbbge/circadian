import { closeSync, mkdirSync, openSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { CIRCADIAN_HOME } from "./turnlog.ts";

const livePath = () => join(CIRCADIAN_HOME(), "turns", ".live");

export function signalLiveTurn() {
  const path = livePath();
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    closeSync(openSync(path, "a")); // No truncation or writes to its contents.
    const now = new Date();
    utimesSync(path, now, now);
  } catch (err) {
    // A shadow hook must not interrupt a user turn over an IO failure.
    console.warn("circadian turn: cannot update live signal", err);
  }
}

export function liveRemainingMs(quietMs: number) {
  const stat = statSync(livePath(), { throwIfNoEntry: false });
  return stat ? Math.max(0, quietMs - Math.max(0, Date.now() - stat.mtimeMs)) : 0;
}
