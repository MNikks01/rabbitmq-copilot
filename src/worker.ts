import { createServer } from "node:http";
import pino from "pino";
import { loadConfig } from "./config.js";
import { closeServer, installShutdown } from "./lib/lifecycle.js";
import { createMetrics } from "./lib/metrics.js";
import { runExplainJobs } from "./modules/explain/jobs.js";
import { ExplainRepository } from "./modules/explain/repository.js";
import { checkBroker } from "./modules/snapshot/check.js";
import { createRuntime } from "./runtime.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
const { pool, explainer } = await createRuntime(config, log, 5, "rabbitmq-copilot-worker");
const metrics = createMetrics();
const explainStore = new ExplainRepository(pool);
const target = config.RABBITMQ_URL
  ? { url: config.RABBITMQ_URL, username: config.RABBITMQ_USER ?? "guest", password: config.RABBITMQ_PASSWORD ?? "guest" }
  : null;
if (!explainer) log.warn("ANTHROPIC_API_KEY not set: explanations disabled");
if (!target) log.warn("RABBITMQ_URL not set: scheduled broker checks disabled");

let lastTick = Date.now();
let lastCheckAt = 0;
const stop = new AbortController();

const health = createServer((req, res) => {
  void (async () => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": metrics.registry.contentType }).end(await metrics.registry.metrics());
      return;
    }
    if (req.url !== "/healthz") {
      res.writeHead(404).end();
      return;
    }
    const stalled = Date.now() - lastTick > config.WORKER_TICK_SECONDS * 10_000;
    res.writeHead(stalled ? 503 : 200, { "content-type": "application/json" }).end(JSON.stringify({ status: stalled ? "stalled" : "ok" }));
  })();
});
health.listen(config.WORKER_PORT, config.HOST);

let loopDone: Promise<void> = Promise.resolve();
installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Finish the current explanation or check; an unfinished explanation is reclaimed after 10 minutes.
  async () => {
    stop.abort();
    await loopDone;
  },
  () => closeServer(health),
  () => pool.end(),
]);

async function loop() {
  while (!stop.signal.aborted) {
    try {
      if (target && Date.now() - lastCheckAt >= config.CHECK_INTERVAL_SECONDS * 1000) {
        await checkBroker(target, metrics, log);
        lastCheckAt = Date.now();
      }
      while (!stop.signal.aborted && (await runExplainJobs(explainStore, explainer, metrics, log)) > 0);
    } catch (err) {
      log.error({ err }, "worker tick failed");
    }
    lastTick = Date.now();
    metrics.workerLastTick.set(lastTick / 1000);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, config.WORKER_TICK_SECONDS * 1000);
      stop.signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
    });
  }
}

loopDone = loop();
await loopDone;
