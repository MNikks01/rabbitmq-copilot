#!/usr/bin/env node
import { parseArgs } from "node:util";
import { loadCliConfig } from "./config.js";
import { analyse } from "./modules/rules/engine.js";
import { fetchSnapshot } from "./modules/snapshot/client.js";
import { formatReport } from "./modules/snapshot/format.js";

const usage = `rmq-copilot analyze [--url http://localhost:15672] [--user guest] [--json] [--submit https://copilot.example.com]
  Password from RABBITMQ_PASSWORD; API key for --submit from COPILOT_API_KEY.
  Exit code: 0 healthy, 1 error, 2 critical findings (use it to fail a CI job).`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== "analyze") {
    console.log(usage);
    process.exitCode = command ? 1 : 0;
    return;
  }
  const { values } = parseArgs({
    args: rest,
    options: { url: { type: "string" }, user: { type: "string" }, json: { type: "boolean", default: false }, submit: { type: "string" } },
  });
  const env = loadCliConfig();
  const url = values.url ?? env.RABBITMQ_URL ?? "http://localhost:15672";
  const snapshot = await fetchSnapshot({
    url,
    username: values.user ?? env.RABBITMQ_USER ?? "guest",
    password: env.RABBITMQ_PASSWORD ?? "guest",
  });
  const report = analyse(snapshot);
  console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));

  if (values.submit) {
    if (!env.COPILOT_API_KEY) throw new Error("COPILOT_API_KEY is required with --submit");
    const res = await fetch(new URL("/v1/analyses", values.submit), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.COPILOT_API_KEY}` },
      body: JSON.stringify({ source: `cli:${new URL(url).host}`, snapshot }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`submit failed: HTTP ${res.status} ${await res.text()}`);
    const { id } = (await res.json()) as { id: string };
    console.error(`submitted analysis ${id}`);
  }
  process.exitCode = report.counts.critical > 0 ? 2 : 0;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
