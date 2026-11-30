import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fetchSnapshot } from "../../src/modules/snapshot/client.js";
import { formatReport } from "../../src/modules/snapshot/format.js";
import { analyse } from "../../src/modules/rules/engine.js";
import { SnapshotSchema } from "../../src/modules/snapshot/schema.js";

const fx = JSON.parse(readFileSync(new URL("../fixtures/snapshot.json", import.meta.url), "utf8"));

const fakeApi = (status = 200) => {
  const calls: { url: string; auth: string | null }[] = [];
  const impl = ((url: string, init: RequestInit) => {
    calls.push({ url, auth: new Headers(init.headers).get("authorization") });
    const path = new URL(url).pathname.replace("/api", "");
    const body: Record<string, unknown> = {
      "/overview": { rabbitmq_version: "4.4.1", cluster_name: "c" },
      "/nodes": fx.nodes,
      "/queues": fx.queues.map((q: object) => ({ ...q, extra_field: 1 })),
      "/exchanges": fx.exchanges,
      "/consumers": fx.consumers,
      "/policies": fx.policies,
    };
    return Promise.resolve(new Response(JSON.stringify(body[path]), { status }));
  }) as unknown as typeof fetch;
  return { impl, calls };
};

describe("fetchSnapshot", () => {
  it("reads the management API with basic auth and validates the result", async () => {
    const { impl, calls } = fakeApi();
    const s = await fetchSnapshot({ url: "http://rmq:15672/", username: "u", password: "p" }, impl);
    expect(SnapshotSchema.parse(s).queues).toHaveLength(fx.queues.length);
    expect(calls[0]!.auth).toBe(`Basic ${Buffer.from("u:p").toString("base64")}`);
    expect(calls.map((c) => c.url)).toContain("http://rmq:15672/api/overview");
  });
  it("reports rejected credentials clearly and refuses non-http URLs", async () => {
    await expect(fetchSnapshot({ url: "http://rmq:15672", username: "u", password: "bad" }, fakeApi(401).impl)).rejects.toThrow(
      /credentials/,
    );
    await expect(fetchSnapshot({ url: "file:///etc/passwd", username: "u", password: "p" })).rejects.toThrow(/http/);
  });
  it("accepts [] for an empty effective policy, as the API sends it", () => {
    const q = { ...fx.queues[0], effective_policy_definition: [] };
    expect(SnapshotSchema.parse({ ...fx, queues: [q] }).queues[0]!.effective_policy_definition).toEqual({});
  });
});

describe("formatReport", () => {
  it("prints a summary line and one block per finding", () => {
    const text = formatReport(analyse(SnapshotSchema.parse(fx)));
    expect(text).toMatch(/^RabbitMQ 4\.4\.1/);
    expect(text).toContain("[CRIT] Queue orders has 300 ready messages and no consumers");
  });
});
