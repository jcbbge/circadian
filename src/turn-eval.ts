// Score the first relevant candidate; expect lists alternate pointers to the same moment.
const KINDS = ["exact", "voice-typo", "paraphrase", "old"] as const;
type Kind = typeof KINDS[number];
interface Probe { query: string; expect: string[]; kind: Kind }
interface ProbeResult extends Probe {
  rank: number | null;
  matched: string | null;
  vector_error?: string;
}

export function parseProbes(raw: string): Probe[] {
  const probes = raw.split("\n").flatMap((line, i): Probe[] => {
    if (!line.trim()) return [];
    try {
      const p = JSON.parse(line);
      if (typeof p?.query !== "string" || !p.query.trim() || !KINDS.includes(p.kind) ||
        !Array.isArray(p.expect) || !p.expect.length ||
        !p.expect.every((ptr: unknown) => typeof ptr === "string" && /^pi:[^\s#]+#[^\s#]+$/.test(ptr))) {
        throw new Error("expected query, kind and a nonempty array of pi:<session>#<entry> pointers");
      }
      return [{ query: p.query, expect: p.expect, kind: p.kind }];
    } catch (err) {
      throw new Error(`turn-eval fixture line ${i + 1}: ${String(err)}`);
    }
  });
  if (!probes.length) throw new Error("turn-eval fixture has no probes");
  return probes;
}

function summarize(rows: ProbeResult[]) {
  const hits_at_10 = rows.filter((r) => r.rank !== null && r.rank <= 10).length;
  const hits_at_20 = rows.filter((r) => r.rank !== null && r.rank <= 20).length;
  const n = rows.length;
  return {
    n, hits_at_10, hits_at_20,
    recall_at_10: n ? hits_at_10 / n : null,
    recall_at_20: n ? hits_at_20 / n : null,
    mrr: n ? rows.reduce((sum, r) => sum + (r.rank !== null && r.rank <= 20 ? 1 / r.rank : 0), 0) / n : null,
    vector_errors: rows.filter((r) => r.vector_error !== undefined).length,
  };
}

export async function evaluateProbes(
  probes: Probe[],
  retrieve: (query: string) => Promise<{ pointers: string[]; vector_error?: string }>,
) {
  const results: ProbeResult[] = [];
  for (const probe of probes) {
    const { pointers, vector_error } = await retrieve(probe.query);
    const i = pointers.slice(0, 20).findIndex((ptr) => probe.expect.includes(ptr));
    results.push({ ...probe, rank: i < 0 ? null : i + 1, matched: i < 0 ? null : pointers[i], vector_error });
  }
  return {
    overall: summarize(results),
    by_kind: Object.fromEntries(KINDS.map((kind) => [kind, summarize(results.filter((r) => r.kind === kind))])),
    probes: results,
  };
}
