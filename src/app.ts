import express from "express";
import type pg from "pg";
import type { Config } from "./config.js";
import { bearerAuth, createBaseApp, finish, perMinute } from "./lib/http.js";
import { idempotency } from "./lib/idempotency.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { AnalysisRepository } from "./modules/analyses/repository.js";
import { analysisRoutes } from "./modules/analyses/routes.js";
import { AnalysisService } from "./modules/analyses/service.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";
import { healthRoutes } from "./modules/health/routes.js";

export interface AppDeps {
  config: Pick<Config, "LOG_LEVEL" | "RATE_LIMIT_PER_MINUTE" | "ANALYSE_LIMIT_PER_MINUTE" | "TRUST_PROXY" | "CORS_ORIGINS">;
  pool: pg.Pool;
  explanationsEnabled: boolean;
  metrics?: Metrics;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

/** Composition root: wires modules together. HTTP lives in routes, logic in services, SQL in repositories. */
export function buildApp({ config, pool, explanationsEnabled, metrics = createMetrics(), isShuttingDown = () => false }: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
  });
  const keys = new ApiKeyRepository(pool);

  app.use(healthRoutes({ metrics, isShuttingDown, ping: () => pool.query("SELECT 1") }));
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  // Snapshots of large brokers are big; 5 MB covers roughly 20k queues.
  app.use(express.json({ limit: "5mb" }));
  app.use(
    analysisRoutes({
      service: new AnalysisService(new AnalysisRepository(pool), explanationsEnabled),
      authenticate: bearerAuth((k) => keys.findActiveId(k)),
      idempotency: idempotency(pool),
      analyseLimit: perMinute(config.ANALYSE_LIMIT_PER_MINUTE),
    }),
  );
  return finish(app);
}
