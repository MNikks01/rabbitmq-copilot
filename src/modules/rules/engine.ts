import type { Snapshot } from "../snapshot/schema.js";
import { RULES } from "./rules.js";
import { DEFAULT_THRESHOLDS, SEVERITIES, type Finding, type Rule, type Severity, type Thresholds } from "./types.js";

export interface Report {
  broker: Snapshot["broker"];
  capturedAt: string;
  totals: { queues: number; nodes: number; consumers: number };
  /** 100 minus 25 per critical, 8 per warning and 1 per info finding, floored at 0. */
  score: number;
  counts: Record<Severity, number>;
  findings: Finding[];
}

const WEIGHT: Record<Severity, number> = { critical: 25, warning: 8, info: 1 };

/** Runs every rule over a snapshot. Pure: same snapshot and thresholds, same report. */
export function analyse(snapshot: Snapshot, thresholds: Partial<Thresholds> = {}, rules: readonly Rule[] = RULES): Report {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const findings = rules
    .flatMap((r) => r.check(snapshot, t))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.title.localeCompare(b.title));
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length])) as Record<
    Severity,
    number
  >;
  return {
    broker: snapshot.broker,
    capturedAt: snapshot.capturedAt,
    totals: { queues: snapshot.queues.length, nodes: snapshot.nodes.length, consumers: snapshot.consumers.length },
    score: Math.max(0, 100 - SEVERITIES.reduce((sum, s) => sum + WEIGHT[s] * counts[s], 0)),
    counts,
    findings,
  };
}
