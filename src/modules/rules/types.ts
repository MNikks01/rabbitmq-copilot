import type { Snapshot } from "../snapshot/schema.js";

export const SEVERITIES = ["critical", "warning", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface Finding {
  ruleId: string;
  severity: Severity;
  resource: { kind: "queue" | "node"; vhost?: string; name: string };
  title: string;
  /** Measured facts that triggered the rule. */
  evidence: Record<string, string | number | boolean | null>;
  recommendation: string;
  /** A command that applies the fix, when one exists. */
  fix?: string;
}

export interface Thresholds {
  /** Ready messages with no consumers before it is a problem. */
  backlog: number;
  /** Unacknowledged messages on one queue before it is a problem. */
  unacked: number;
  /** Prefetch above this is a warning. */
  maxPrefetch: number;
  /** Memory and file-descriptor use ratio that warns. */
  resourceRatio: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = { backlog: 100, unacked: 5_000, maxPrefetch: 1_000, resourceRatio: 0.8 };

/** A rule is a pure function from a snapshot to findings. Add a rule by adding one to rules.ts. */
export interface Rule {
  id: string;
  description: string;
  check(snapshot: Snapshot, t: Thresholds): Finding[];
}
