# RabbitMQ Health Copilot

Checks a RabbitMQ broker for the misconfigurations that cause incidents: missing dead-letter exchanges, unlimited prefetch, unconsumed backlogs and unbounded queues. It explains each problem and gives the exact command to fix it. You can run it as a CLI in CI, as an API that stores reports, or as a worker that exports findings to Prometheus.

## Features

- **Ingest:** the copilot reads one snapshot of the management API with read-only GETs. It covers overview, nodes, queues, exchanges, consumers and policies, and validates each response with zod.
- **Rules (12 pure functions reporting 16 kinds of finding; the prefetch rule covers three, memory and disk two each):**

  | Rule                    | Severity                        | Catches                                                |
  | ----------------------- | ------------------------------- | ------------------------------------------------------ |
  | `dlx-target-missing`    | critical                        | A queue dead-letters to an exchange that doesn't exist |
  | `backlog-no-consumers`  | critical                        | Ready messages with no consumers                       |
  | `prefetch-unlimited`    | critical                        | Manual-ack consumers with prefetch 0                   |
  | `node-down`             | critical                        | A cluster node isn't running                           |
  | `memory-alarm`          | critical                        | Memory alarm raised                                    |
  | `disk-alarm`            | critical                        | Disk alarm raised                                      |
  | `dlx-missing`           | warning                         | A durable queue has no dead-letter exchange            |
  | `dead-letter-backlog`   | warning                         | A DLQ is filling up                                    |
  | `prefetch-too-high`     | warning                         | Prefetch above the limit                               |
  | `auto-ack`              | warning                         | Auto-ack consumers on a durable queue                  |
  | `unacked-high`          | warning                         | A large unacknowledged count                           |
  | `memory-high`           | warning                         | Memory close to the limit                              |
  | `disk-low`              | warning                         | Disk close to the limit                                |
  | `file-descriptors-high` | warning                         | File descriptors nearly used up                        |
  | `queue-unbounded`       | info, or warning with a backlog | No length limit                                        |
  | `classic-on-cluster`    | info                            | Classic queues on a multi-node cluster                 |

  Each finding has evidence, a recommendation and, where one exists, a fix command. Policies count: a `max-length` or `dead-letter-exchange` set by policy satisfies the rules, and the copilot matches policies itself in case the management API reports them late. Thresholds can be overridden per request.

- **Score:** 100 minus 25 per critical, 8 per warning and 1 per info finding.
- **CLI:** `rmq-copilot analyze --url ...` prints the report, or JSON with `--json`. It exits 2 when there are critical findings, so you can fail a CI job on it. `--submit` stores the report through the API.
- **Explanations:** when `ANTHROPIC_API_KEY` is set, a worker asks Claude for a prioritised, plain-language action plan for each stored analysis. Without a key the status is `disabled` and everything else works.
- **Scheduled checks:** with `RABBITMQ_URL` set, the worker checks the broker every `CHECK_INTERVAL_SECONDS`. It exports `rabbitmq_copilot_findings{rule,severity}` and `rabbitmq_copilot_score` for Prometheus, and `ops/prometheus/alerts.yml` alerts on them.
- **No frontend:** the CLI, the API and the Prometheus metrics are the interfaces.

| Endpoint                              | Auth       | Purpose                                                                                       |
| ------------------------------------- | ---------- | --------------------------------------------------------------------------------------------- |
| `GET /v1/rules`                       | no         | The rule catalogue                                                                            |
| `POST /v1/analyses`                   | Bearer key | Analyse a snapshot `{source?, snapshot, thresholds?}` (`Idempotency-Key` supported)           |
| `GET /v1/analyses?limit=20&offset=0`  | Bearer key | Your analyses, newest first                                                                   |
| `GET /v1/analyses/:id`                | Bearer key | Full report and explanation (owner only)                                                      |
| `GET /healthz`, `/readyz`, `/metrics` | no         | Liveness, readiness (DB, and draining), Prometheus (worker: `:9091/healthz`, `:9091/metrics`) |

## Run

```bash
pnpm install && pnpm build
RABBITMQ_PASSWORD=... node dist/cli.js analyze --url https://rabbitmq.internal:15672 --user monitoring
```

To run the full stack:

```bash
cp .env.example .env                                  # set POSTGRES_PASSWORD and RABBITMQ_PASSWORD
docker compose --profile demo up -d --build           # api :3000, worker, plus a demo broker on :15672
docker compose exec api node dist/keys.js my-team     # prints an API key once
COPILOT_API_KEY=rmq_... node dist/cli.js analyze --url http://localhost:15672 --user copilot --submit http://localhost:3000
```

Point `RABBITMQ_URL` at your own broker instead of the demo one, using a user with the read-only `monitoring` tag.

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm lint && pnpm typecheck && pnpm build
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres \
RABBITMQ_URL=http://localhost:15672 RABBITMQ_AMQP_URL=amqp://guest:guest@localhost:5672 pnpm test   # each group skips without its env
k6 run -e API_KEY=rmq_... load/k6.js
```

## Tech

TypeScript (ESM, strict), Express 5 (helmet, express-rate-limit, pino-http), Postgres 17 via `pg`, zod, prom-client, Sentry, the Anthropic SDK, Vitest + supertest, k6.

```
src/modules/snapshot/   management API client, snapshot schema, scheduled check, text report
src/modules/rules/      Rule interface, the rules, analyse() (pure; the CLI and API share it)
src/modules/analyses/   routes → service → repository (owner-scoped)
src/modules/explain/    Claude provider, Postgres job queue (FOR UPDATE SKIP LOCKED), job runner
src/modules/auth/, health/
src/lib/                Express setup, pool, migrations, lifecycle, metrics, error tracking, idempotency
src/app.ts, server.ts, worker.ts, cli.ts   composition roots; config.ts is the only reader of process.env
ops/prometheus/  scripts/  load/
```

**Type safety:** strict TypeScript with `noUncheckedIndexedAccess`, type-checked ESLint rules, typed SQL rows, and zod on env, request bodies and every management API response.

**Reliability:**

- **Database pool:** connect, idle and statement timeouts. The API keeps up to 10 connections and the worker up to 5, so keep (API replicas × 10 + workers × 5) below `max_connections`.
- **Shutdown:** SIGTERM first fails readiness, then drains in-flight requests and finishes the current check or explanation, under a hard deadline.
- **Timeouts and retries:** management calls time out after 10 s, and Claude calls after 60 s with 2 SDK retries. A failed explanation is retried at most 3 times, and a stuck one is reclaimed after 10 minutes.
- **Idempotent creates:** `POST /v1/analyses` accepts an `Idempotency-Key`.
- **Indexes:** an owner-and-time index serves listings, and a partial index serves the explanation queue.

**Security:**

- **Broker access:** the copilot only reads (GET) from the broker. Broker credentials come only from env and are never stored or logged.
- **Access control:** API keys are hashed, and analyses are scoped to their owner (another key gets 404).
- **Request limits:** per-IP rate limit plus a per-route limit on analyses, and a 5 MB body cap (about 20,000 queues).
- **CORS and logs:** CORS is limited to an allowlist (none by default), and authorization and idempotency headers are redacted from logs.
- **LLM input:** queue names reach the LLM wrapped as untrusted data.
- **Image and code scanning:** CI scans every image with Trivy and fails on fixable HIGH or CRITICAL CVEs. CodeQL runs on pushes, pull requests and weekly. Runtime images drop npm and corepack, and the Node base image is pinned by digest.
- **Runtime:** containers run non-root on a read-only filesystem with all capabilities dropped. CI runs `pnpm audit`, and Dependabot is on.

**Monitoring:**

- **Metrics:** per-route latency, and `dependency_up` and latency for Postgres, RabbitMQ and Anthropic.
- **Prometheus:** `ops/prometheus` records p95 and p99 per route. It alerts on critical broker findings, a score below 60, a stale broker check, API or worker down, 5xx rate, p99 latency and failing dependencies. Start it with `docker compose --profile monitoring up` (port 9090).
- **Error tracking:** set `SENTRY_DSN` to report errors to Sentry.
- **What to watch:** `RabbitMQCriticalFinding` and `BrokerCheckStale`.

**Operations:**

- **Backups:** `scripts/backup.sh`, `restore.sh` and `backup-restore-test.sh`. The test restores into a scratch database and compares row counts.
- **Staging smoke test:** `scripts/smoke.sh <base-url> [api-key]`.
- **Rollback:** images are tagged with the git SHA, and migrations are additive only.
- **CI:** runs audit, lint (including the circular-dependency check), typecheck, build, and tests against real Postgres and RabbitMQ 4.4. It also validates the alert rules and runs an end-to-end check on the Compose stack with the demo broker: smoke test, worker check, backup and restore, and a graceful stop.

**Measured** on an M-series laptop with the API on the host and Postgres in Docker, with rate limits raised for the single load-test IP. The load was 20 analyses per second (each on a full 5-queue snapshot) plus 20 readers for 40 s. That gave 0 errors in 3,929 requests, with a 95th-percentile latency of 18 ms for analyses and 22 ms for reads.

## Tradeoffs

- **Snapshot rules, not trends.** Rules look at one snapshot, so growth rates such as "backlog rising for 10 minutes" are left to Prometheus over the exported metrics.
- **Fixed thresholds.** They don't learn per-queue baselines.
- **Heuristic DLQ detection.** Dead-letter queues are recognised by name (`dlq`, `dead`, `error`, `retry`, `parking`).
- **One broker per worker.** For many brokers, run the CLI from CI or a cron job against each one.
- **Stats lag.** The management API refreshes stats every 5 s, so consumer counts can lag a fresh deploy.
- **Live explanations not tested here.** There's no Anthropic key on the build machine, so explanations are covered with a stubbed provider only.
