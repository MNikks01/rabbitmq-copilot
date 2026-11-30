import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/** Process, per-route latency, per-dependency health and broker-check metrics. One registry per process. */
export function createMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const httpDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP request duration",
    labelNames: ["method", "route", "status_code"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const dependencyUp = new Gauge({
    name: "dependency_up",
    help: "1 if the last call to the dependency succeeded",
    labelNames: ["dependency"],
    registers: [registry],
  });
  const dependencyLatency = new Histogram({
    name: "dependency_latency_seconds",
    help: "Latency of calls to a dependency",
    labelNames: ["dependency"],
    buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 30],
    registers: [registry],
  });

  /** Times a call to a dependency and records whether it succeeded. */
  async function track<T>(dependency: string, fn: () => Promise<T>): Promise<T> {
    const end = dependencyLatency.startTimer({ dependency });
    try {
      const result = await fn();
      dependencyUp.set({ dependency }, 1);
      return result;
    } catch (err) {
      dependencyUp.set({ dependency }, 0);
      throw err;
    } finally {
      end();
    }
  }

  const explanations = new Counter({
    name: "explanations_total",
    help: "LLM explanation attempts by outcome",
    labelNames: ["status"],
    registers: [registry],
  });
  const findings = new Gauge({
    name: "rabbitmq_copilot_findings",
    help: "Findings from the last scheduled broker check, by rule and severity",
    labelNames: ["rule", "severity"],
    registers: [registry],
  });
  const score = new Gauge({
    name: "rabbitmq_copilot_score",
    help: "Health score (0-100) from the last scheduled check",
    registers: [registry],
  });
  const lastCheck = new Gauge({
    name: "rabbitmq_copilot_last_check_timestamp_seconds",
    help: "Unix time of the last successful broker check",
    registers: [registry],
  });
  const workerLastTick = new Gauge({
    name: "worker_last_tick_timestamp_seconds",
    help: "Unix time of the worker's last completed tick",
    registers: [registry],
  });

  return { registry, httpDuration, track, explanations, findings, score, lastCheck, workerLastTick };
}

export type Metrics = ReturnType<typeof createMetrics>;
