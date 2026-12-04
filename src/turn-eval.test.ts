import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateProbes, parseProbes } from "./turn-eval.ts";

const ptr = (n: number) => `pi:session#entry${n}`;
const pointers = Array.from({ length: 21 }, (_, i) => ptr(i + 1));
const row = (query: string, kind: string, ...expect: string[]) => JSON.stringify({ query, expect, kind });

test("scores the first acceptable pointer at the 10/20 boundaries, with misses in the denominator", async () => {
  const probes = parseProbes([
    row("two answers", "exact", ptr(20), ptr(10)),
    row("voice typo", "voice-typo", ptr(20)),
    row("too deep", "exact", ptr(21)),
  ].join("\n"));
  const report = await evaluateProbes(probes, async (q) => ({ pointers, vector_error: q === "too deep" ? "no vectors" : undefined }));
  assert.deepEqual(report.probes.map((r) => [r.rank, r.matched]), [[10, ptr(10)], [20, ptr(20)], [null, null]]);
  assert.equal(report.overall.recall_at_10, 1 / 3);
  assert.equal(report.overall.recall_at_20, 2 / 3);
  assert.equal(report.overall.mrr, (1 / 10 + 1 / 20) / 3);
  assert.equal(report.overall.vector_errors, 1);
  assert.equal(report.by_kind.exact.recall_at_20, 1 / 2);
  assert.equal(report.by_kind["voice-typo"].mrr, 1 / 20);
  assert.equal(report.by_kind.old.recall_at_20, null);
});

test("rejects malformed fixtures instead of silently counting them as misses", () => {
  assert.throws(() => parseProbes("\n"), /no probes/);
  assert.throws(() => parseProbes(`${row("valid", "old", ptr(1))}\n{`), /fixture line 2/);
  assert.throws(() => parseProbes(row("no expected answer", "exact")), /fixture line 1/);
  assert.throws(() => parseProbes(row("wrong pointer format", "paraphrase", "mind:elsewhere")), /fixture line 1/);
});
