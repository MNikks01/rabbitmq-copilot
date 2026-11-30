import { z } from "zod";

const Common = {
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  /** Management API of the broker the worker checks on a schedule (optional). */
  RABBITMQ_URL: z.url().optional(),
  RABBITMQ_USER: z.string().optional(),
  RABBITMQ_PASSWORD: z.string().optional(),
};

const ConfigSchema = z.object({
  ...Common,
  DATABASE_URL: z.url(),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  WORKER_PORT: z.coerce.number().int().positive().default(9091),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  ANALYSE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(30),
  TRUST_PROXY: z.stringbool().default(false),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /** Server-side cap per SQL statement; a runaway query fails instead of holding a connection. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).default(5000),
  /** Hard deadline for graceful shutdown; covers an in-flight LLM call. */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
  CHECK_INTERVAL_SECONDS: z.coerce.number().int().min(10).default(60),
  WORKER_TICK_SECONDS: z.coerce.number().int().min(1).default(15),
  /** LLM explanations are on when an Anthropic key is present. */
  ANTHROPIC_API_KEY: z.string().optional(),
  EXPLAIN_MODEL: z.string().default("claude-opus-5-5"),
  /** Comma-separated browser origins allowed by CORS; unset means no cross-origin access. */
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url())),
  /** Error tracking is off unless a Sentry DSN is set. */
  SENTRY_DSN: z.url().optional(),
  APP_ENV: z.enum(["development", "staging", "production"]).default("development"),
  /** Release identifier for error tracking; CI sets it to the git SHA. */
  GIT_SHA: z.string().max(64).optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

// Compose passes unset optional variables as "", which must mean "not configured".
const present = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(present(env));
  if (!parsed.success) throw new Error(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

const CliSchema = z.object({ ...Common, COPILOT_API_KEY: z.string().optional() });
export type CliConfig = z.infer<typeof CliSchema>;

/** The CLI needs no database; it reads only broker credentials and an optional API key. */
export function loadCliConfig(env: NodeJS.ProcessEnv = process.env): CliConfig {
  const parsed = CliSchema.safeParse(present(env));
  if (!parsed.success) throw new Error(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
