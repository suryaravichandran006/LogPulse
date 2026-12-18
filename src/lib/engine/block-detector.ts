import { toTemplate } from "./ingest";
import type { LogEvent } from "./types";

type Block = { features: Set<string>; last?: string; score: number };

// Assign a block on first observation, dropping later partition crossings.
// Only the training prefix contributes template and transition frequencies.
// Neither block IDs nor host addresses are classifier features.
export function blockDetector(events: LogEvent[], bad: Set<string>, trainEnd: number, testStart: number) {
  const partitions = [new Map<string, Block>(), new Map<string, Block>(), new Map<string, Block>()];
  const counts = new Map<string, { total: number; positive: number }>();
  const hits: number[] = [];
  let threshold = Infinity;
  let dropped = 0;
  for (let part = 0; part < 3; part++) {
    const blocks = partitions[part];
    for (const e of events) {
      if (!e.trace_id || (e.timestamp < trainEnd ? 0 : e.timestamp < testStart ? 1 : 2) !== part) continue;
      const key = e.trace_id;
      if (partitions.slice(0,part).some(previous => previous.has(key))) { dropped++; continue; }
      const block: Block = blocks.get(key) ?? { features: new Set(), score: 0 };
      const symbol = e.service_name + "/" + toTemplate(e.message.replace(/blk_-?\d+/g, "<block>"));
      const features = block.last ? [symbol, block.last + " → " + symbol] : [symbol];
      if (/\b(exception|failed|failure|corrupt|error|denied|timeout)\b/i.test(e.message) || ["error","fatal","warn"].includes(e.severity)) {
        features.push("failure-language");
      }
      block.last = symbol;
      for (const feature of features) {
        block.features.add(feature);
        const n = counts.get(feature);
        if (!n || !n.positive) continue;
        const score = (n.positive + 1) / (n.total + 2);
        block.score = Math.max(block.score, score);
        if (part === 2 && score >= threshold) hits.push(e.timestamp);
      }
      blocks.set(key, block);
    }
    if (part === 0) {
      for (const [id, block] of blocks) for (const feature of block.features) {
        const count = counts.get(feature) ?? { total: 0, positive: 0 };
        count.total++;
        if (bad.has(id)) count.positive++;
        counts.set(feature, count);
      }
    }
    if (part === 1) {
      // Optimize block F1 on validation only. Prefer the higher threshold on ties.
      const ranked = [...blocks].sort((a,b) => b[1].score - a[1].score);
      const positives = ranked.filter(([id]) => bad.has(id)).length;
      let tp = 0, best = 0;
      for (let i = 0; i < ranked.length; i++) {
        const [id, block] = ranked[i];
        if (bad.has(id)) tp++;
        if (!block.score || ranked[i+1]?.[1].score === block.score) continue;
        // A low-prevalence stream must not turn routine events into alerts.
        if (i + 1 - tp > (ranked.length - positives) * 0.05) continue;
        const f1 = 2 * tp / (positives + i + 1);
        if (f1 > best) { best = f1; threshold = block.score; }
      }
    }
  }
  // Test labels are consulted only after predictions are frozen.
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (const [id, block] of partitions[2]) {
    if (block.score >= threshold) { if (bad.has(id)) tp++; else fp++; }
    else if (bad.has(id)) fn++; else tn++;
  }
  return { hits, metrics: { tp, fp, fn, tn, dropped, blocks: partitions.map(p => p.size),
    threshold: Number.isFinite(threshold) ? threshold : null } };
}
