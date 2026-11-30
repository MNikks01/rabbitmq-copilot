import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMetrics } from "../../src/lib/metrics.js";
import { analyse } from "../../src/modules/rules/engine.js";
import { checkBroker } from "../../src/modules/snapshot/check.js";
import { fetchSnapshot } from "../../src/modules/snapshot/client.js";
import { BROKER_PASSWORD, BROKER_USER, seedBroker } from "../broker.js";

const mgmtUrl = process.env.RABBITMQ_URL;
const amqpUrl = process.env.RABBITMQ_AMQP_URL;
const target = { url: mgmtUrl ?? "", username: BROKER_USER, password: BROKER_PASSWORD };

describe.skipIf(!mgmtUrl || !amqpUrl)("against a real RabbitMQ", () => {
  let cleanup: () => Promise<void>;
  beforeAll(async () => {
    cleanup = await seedBroker(mgmtUrl!, amqpUrl!);
    // Management stats refresh every 5 s by default.
    await new Promise((r) => setTimeout(r, 6_000));
  }, 30_000);
  afterAll(() => cleanup?.());

  it("captures a snapshot and finds every seeded problem", async () => {
    const report = analyse(await fetchSnapshot(target));
    const found = report.findings.map((f) => `${f.ruleId}:${f.resource.name}`);
    expect(found).toEqual(
      expect.arrayContaining(["prefetch-unlimited:emails", "backlog-no-consumers:orders", "dlx-target-missing:payments"]),
    );
    expect(found.filter((f) => f.endsWith(":invoices"))).toEqual([]);
  });

  it("publishes findings as Prometheus metrics on a scheduled check", async () => {
    const metrics = createMetrics();
    const report = await checkBroker(target, metrics, { info() {}, warn() {} });
    const text = await metrics.registry.metrics();
    expect(report?.counts.critical).toBeGreaterThanOrEqual(3);
    expect(text).toMatch(/rabbitmq_copilot_findings\{rule="prefetch-unlimited",severity="critical"\} 1/);
    expect(text).toMatch(/dependency_up\{dependency="rabbitmq"\} 1/);
    expect(text).toMatch(/rabbitmq_copilot_score \d+/);
  });

  it("records a failed check without throwing", async () => {
    const metrics = createMetrics();
    expect(await checkBroker({ ...target, password: "wrong" }, metrics, { info() {}, warn() {} })).toBeNull();
    expect(await metrics.registry.metrics()).toMatch(/dependency_up\{dependency="rabbitmq"\} 0/);
  });
});
