import type { Metrics } from "../../lib/metrics.js";
import { analyse, type Report } from "../rules/engine.js";
import { fetchSnapshot, type ManagementTarget } from "./client.js";

type Log = { info(o: object, m: string): void; warn(o: object, m: string): void };

/** One scheduled check: snapshot the broker, run the rules, publish findings as Prometheus gauges. */
export async function checkBroker(target: ManagementTarget, metrics: Metrics, log: Log, fetchImpl?: typeof fetch): Promise<Report | null> {
  try {
    const snapshot = await metrics.track("rabbitmq", () => fetchSnapshot(target, fetchImpl));
    const report = analyse(snapshot);
    metrics.findings.reset();
    for (const f of report.findings) metrics.findings.inc({ rule: f.ruleId, severity: f.severity });
    metrics.score.set(report.score);
    metrics.lastCheck.set(Date.now() / 1000);
    log.info({ score: report.score, ...report.counts }, "broker checked");
    return report;
  } catch (err) {
    log.warn({ err: (err as Error).message }, "broker check failed");
    return null;
  }
}
