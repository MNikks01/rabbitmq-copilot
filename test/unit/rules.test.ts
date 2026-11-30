import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { analyse } from "../../src/modules/rules/engine.js";
import { RULES, setting } from "../../src/modules/rules/rules.js";
import { SnapshotSchema, type Snapshot } from "../../src/modules/snapshot/schema.js";

const fixture = (): Snapshot =>
  SnapshotSchema.parse(JSON.parse(readFileSync(new URL("../fixtures/snapshot.json", import.meta.url), "utf8")));
const ids = (s: Snapshot, t = {}) => analyse(s, t).findings.map((f) => `${f.ruleId}:${f.resource.name}`);

describe("analyse on a snapshot captured from a real broker", () => {
  const report = analyse(fixture());

  it("finds the seeded misconfigurations and nothing on the healthy queue", () => {
    expect(ids(fixture())).toEqual(
      expect.arrayContaining([
        "prefetch-unlimited:emails",
        "backlog-no-consumers:orders",
        "dlx-target-missing:payments",
        "dlx-missing:orders",
        "queue-unbounded:orders",
      ]),
    );
    const invoices = report.findings.filter((f) => f.resource.name === "invoices");
    expect(invoices).toEqual([]); // quorum, DLX, max-length via policy, prefetch 20
  });

  it("orders findings by severity and scores them", () => {
    const sev = report.findings.map((f) => f.severity);
    expect(sev).toEqual([...sev].sort((a, b) => ["critical", "warning", "info"].indexOf(a) - ["critical", "warning", "info"].indexOf(b)));
    expect(report.counts.critical).toBe(3);
    expect(report.score).toBe(Math.max(0, 100 - 25 * report.counts.critical - 8 * report.counts.warning - report.counts.info));
  });

  it("does not ask dead-letter queues for their own dead-letter exchange", () => {
    expect(ids(fixture())).not.toContain("dlx-missing:invoices.dlq");
  });

  it("gives copy-pasteable fixes with escaped patterns", () => {
    const fix = analyse(fixture()).findings.find((f) => f.ruleId === "queue-unbounded" && f.resource.name === "invoices.dlq")?.fix;
    expect(fix).toContain(String.raw`'^invoices\.dlq$'`);
  });
});

describe("thresholds and node rules", () => {
  it("respects a higher backlog threshold", () => {
    expect(ids(fixture(), { backlog: 1000 })).not.toContain("backlog-no-consumers:orders");
  });

  it("flags alarms, low disk, file descriptors and down nodes", () => {
    const s = fixture();
    s.nodes = [
      {
        name: "a",
        running: true,
        mem_used: 90,
        mem_limit: 100,
        mem_alarm: false,
        disk_free: 15,
        disk_free_limit: 10,
        disk_free_alarm: false,
        fd_used: 95,
        fd_total: 100,
      },
      { name: "b", running: false, mem_alarm: true, disk_free_alarm: true },
    ];
    expect(ids(s)).toEqual(
      expect.arrayContaining([
        "memory-high:a",
        "disk-low:a",
        "file-descriptors-high:a",
        "node-down:b",
        "memory-alarm:b",
        "disk-alarm:b",
        "classic-on-cluster:orders",
      ]),
    );
  });

  it("flags auto-ack, oversized prefetch and unacked build-up", () => {
    const s = fixture();
    s.consumers.push({ queue: { name: "orders", vhost: "/" }, prefetch_count: 5000, ack_required: false });
    s.queues.find((q) => q.name === "orders")!.messages_unacknowledged = 9000;
    expect(ids(s)).toEqual(expect.arrayContaining(["auto-ack:orders", "prefetch-too-high:orders", "unacked-high:orders"]));
  });

  it("flags a growing dead-letter queue", () => {
    const s = fixture();
    s.queues.find((q) => q.name === "invoices.dlq")!.messages_ready = 500;
    expect(ids(s)).toContain("dead-letter-backlog:invoices.dlq");
  });
});

describe("setting", () => {
  const q = fixture().queues.find((x) => x.name === "payments")!;
  it("prefers queue arguments, then the effective policy, then matching policies by priority", () => {
    expect(setting(q, "dead-letter-exchange")).toBe("missing-dlx");
    const policies = [
      { name: "low", vhost: "/", pattern: "^pay", "apply-to": "queues", definition: { "max-length": 1 }, priority: 0 },
      { name: "high", vhost: "/", pattern: "^pay", "apply-to": "all", definition: { "max-length": 2 }, priority: 5 },
      { name: "other-vhost", vhost: "x", pattern: ".*", "apply-to": "all", definition: { "max-length": 3 }, priority: 9 },
      { name: "broken", vhost: "/", pattern: "(", "apply-to": "all", definition: { "max-length": 4 }, priority: 10 },
    ];
    expect(setting(q, "max-length", policies)).toBe(2);
  });
  it("every rule has a unique id and description", () => {
    expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length);
    for (const r of RULES) expect(r.description.length).toBeGreaterThan(10);
  });
});
