import type { Report } from "../rules/engine.js";

const ICON = { critical: "CRIT", warning: "WARN", info: "INFO" } as const;

/** Plain-text report for terminals and CI logs. */
export function formatReport(report: Report): string {
  const head = [
    `RabbitMQ ${report.broker.version ?? "?"} (${report.broker.clusterName ?? "unknown cluster"})`,
    `Score ${report.score}/100 · ${report.counts.critical} critical · ${report.counts.warning} warning · ${report.counts.info} info · ${report.totals.queues} queues, ${report.totals.nodes} nodes`,
  ];
  if (!report.findings.length) return [...head, "", "No findings."].join("\n");
  const body = report.findings.flatMap((f) => [
    "",
    `[${ICON[f.severity]}] ${f.title}`,
    `       ${f.recommendation}`,
    ...(f.fix ? [`       fix: ${f.fix}`] : []),
  ]);
  return [...head, ...body].join("\n");
}
