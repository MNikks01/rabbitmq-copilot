import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp, type AppDeps } from "../../src/app.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { migrate } from "../../src/lib/migrate.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import { runExplainJobs } from "../../src/modules/explain/jobs.js";
import type { ExplainProvider } from "../../src/modules/explain/provider.js";
import { ExplainRepository } from "../../src/modules/explain/repository.js";
import { inject } from "../inject.js";

const adminUrl = process.env.DATABASE_URL;
const dbName = `rmq_test_${process.pid}_${Date.now()}`;
const snapshot = JSON.parse(readFileSync(new URL("../fixtures/snapshot.json", import.meta.url), "utf8"));
const config: AppDeps["config"] = {
  LOG_LEVEL: "silent",
  RATE_LIMIT_PER_MINUTE: 1000,
  ANALYSE_LIMIT_PER_MINUTE: 1000,
  TRUST_PROXY: false,
  CORS_ORIGINS: [],
};
const silent = { warn() {} };

describe.skipIf(!adminUrl)("analyses API and explanation queue (Postgres)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: ReturnType<typeof buildApp>;
  let keyA: string;
  let keyB: string;
  const auth = (k: string) => ({ authorization: `Bearer ${k}` });
  const create = (k: string, body: object, headers: Record<string, string> = {}) =>
    inject(app, { method: "POST", url: "/v1/analyses", headers: { ...auth(k), ...headers }, payload: body });

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    expect(await migrate(pool)).toEqual(["001_init.sql", "002_idempotency.sql"]);
    const keys = new ApiKeyRepository(pool);
    keyA = await keys.create("team-a");
    keyB = await keys.create("team-b");
    app = buildApp({ config, pool, explanationsEnabled: true });
  });

  afterAll(async () => {
    await pool?.end();
    // pool.end() can resolve before the last backend disconnects; dropping WITH (FORCE) then kills it and raises an unhandled client error.
    if (admin) {
      const db = admin;
      const connected = async () =>
        (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [dbName])).rows[0]?.n;
      await vi.waitFor(async () => expect(await connected()).toBe(0));
    }
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  it("serves health, readiness, metrics and the public rule list", async () => {
    expect((await inject(app, "/healthz")).statusCode).toBe(200);
    expect((await inject(app, "/readyz")).json()).toEqual({ status: "ready" });
    expect((await inject(app, "/metrics")).body).toMatch(/dependency_up\{dependency="postgres"\} 1/);
    expect((await inject(app, "/v1/rules")).json().rules.length).toBeGreaterThan(5);
  });

  it("requires an API key and a valid snapshot", async () => {
    expect((await inject(app, { method: "POST", url: "/v1/analyses", payload: { snapshot } })).statusCode).toBe(401);
    expect((await inject(app, { method: "POST", url: "/v1/analyses", headers: auth("rmq_wrong"), payload: { snapshot } })).statusCode).toBe(
      401,
    );
    const bad = await create(keyA, { snapshot: { ...snapshot, queues: "nope" } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("Invalid request");
    expect((await create(keyA, { snapshot, thresholds: { resourceRatio: 2 } })).statusCode).toBe(400);
  });

  it("analyses a snapshot, stores it and scopes it to the owner", async () => {
    const res = await create(keyA, { source: "staging", snapshot });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ source: "staging", explanationStatus: "pending", counts: { critical: 3 } });
    expect(body.findings.map((f: { ruleId: string }) => f.ruleId)).toContain("prefetch-unlimited");

    const mine = await inject(app, { url: `/v1/analyses/${body.id}`, headers: auth(keyA) });
    expect(mine.json().report.findings).toHaveLength(body.findings.length);
    expect((await inject(app, { url: `/v1/analyses/${body.id}`, headers: auth(keyB) })).statusCode).toBe(404);
    expect((await inject(app, { url: "/v1/analyses", headers: auth(keyB) })).json().analyses).toEqual([]);
    expect((await inject(app, { url: "/v1/analyses/not-a-uuid", headers: auth(keyA) })).statusCode).toBe(404);
  });

  it("replays an Idempotency-Key retry and paginates the list", async () => {
    const headers = { "idempotency-key": "analysis-retry-1" };
    const first = await create(keyA, { source: "cron", snapshot }, headers);
    const retry = await create(keyA, { source: "cron", snapshot }, headers);
    expect(retry.json().id).toBe(first.json().id);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect((await create(keyA, { source: "other", snapshot }, headers)).statusCode).toBe(422);

    const all = (await inject(app, { url: "/v1/analyses?limit=100", headers: auth(keyA) })).json().analyses;
    expect(all).toHaveLength(2);
    const page = (await inject(app, { url: "/v1/analyses?limit=1&offset=1", headers: auth(keyA) })).json();
    expect(page).toMatchObject({ limit: 1, offset: 1 });
    expect(page.analyses).toEqual([all[1]]);
  });

  it("marks clean brokers as needing no explanation and respects a disabled explainer", async () => {
    const clean = { ...snapshot, queues: [], consumers: [] };
    expect((await create(keyA, { snapshot: clean })).json().explanationStatus).toBe("not_needed");
    const noLlm = buildApp({ config, pool, explanationsEnabled: false });
    const res = await inject(noLlm, { method: "POST", url: "/v1/analyses", headers: auth(keyB), payload: { snapshot } });
    expect(res.json().explanationStatus).toBe("disabled");
  });

  it("explains pending analyses and gives up after three failures", async () => {
    let calls = 0;
    const flaky: ExplainProvider = {
      explain(report) {
        calls++;
        return report.findings.some((f) => f.resource.name === "orders") && calls > 2
          ? Promise.resolve({ status: "done", text: "Fix prefetch on emails first." })
          : Promise.reject(new Error("529 overloaded"));
      },
    };
    const store = new ExplainRepository(pool);
    for (let i = 0; i < 6; i++) await runExplainJobs(store, flaky, createMetrics(), silent);
    const { rows } = await pool.query<{ explanation_status: string; n: string }>(
      "SELECT explanation_status, count(*) AS n FROM analyses GROUP BY 1 ORDER BY 1",
    );
    expect(rows.map((r) => r.explanation_status)).toEqual(expect.arrayContaining(["done"]));
    expect(rows.find((r) => r.explanation_status === "pending")).toBeUndefined();
    const explained = (await inject(app, { url: "/v1/analyses?limit=100", headers: auth(keyA) }))
      .json()
      .analyses.find((a: { explanationStatus: string }) => a.explanationStatus === "done");
    expect((await inject(app, { url: `/v1/analyses/${explained.id}`, headers: auth(keyA) })).json().explanation).toBe(
      "Fix prefetch on emails first.",
    );
  });

  it("reports not ready when the database is unreachable", async () => {
    const dead = new pg.Pool({ connectionString: "postgres://x:y@127.0.0.1:1/none", connectionTimeoutMillis: 500 });
    expect((await inject(buildApp({ config, pool: dead, explanationsEnabled: false }), "/readyz")).statusCode).toBe(503);
    await dead.end();
  });

  it("fails readiness once shutdown starts", async () => {
    let stopping = false;
    const draining = buildApp({ config, pool, explanationsEnabled: false, isShuttingDown: () => stopping });
    expect((await inject(draining, "/readyz")).statusCode).toBe(200);
    stopping = true;
    expect((await inject(draining, "/readyz")).statusCode).toBe(503);
  });
});
