import Anthropic from "@anthropic-ai/sdk";
import type { Logger } from "pino";
import type { Config } from "./config.js";
import { initErrorTracking } from "./lib/errors.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { ClaudeExplainProvider, type ExplainProvider } from "./modules/explain/provider.js";

/** Shared wiring for the API and worker processes. */
export async function createRuntime(config: Config, log: Logger, poolSize: number, name: string) {
  initErrorTracking({ dsn: config.SENTRY_DSN, environment: config.APP_ENV, release: config.GIT_SHA });
  const pool = createPool({ ...config, DB_POOL_MAX: Math.min(config.DB_POOL_MAX, poolSize) }, log, name);
  await migrate(pool);
  const explainer: ExplainProvider | null = config.ANTHROPIC_API_KEY
    ? new ClaudeExplainProvider(new Anthropic({ apiKey: config.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 60_000 }), config.EXPLAIN_MODEL)
    : null;
  return { pool, explainer };
}
