import { z } from "zod";
import { ConsumerSchema, ExchangeSchema, NodeSchema, PolicySchema, QueueSchema, type Snapshot } from "./schema.js";

export interface ManagementTarget {
  /** Management API base, e.g. http://localhost:15672 */
  url: string;
  username: string;
  password: string;
  timeoutMs?: number;
}

const Overview = z.object({ rabbitmq_version: z.string().nullish(), cluster_name: z.string().nullish() });
const QUEUE_COLUMNS =
  "name,vhost,type,durable,auto_delete,exclusive,arguments,policy,effective_policy_definition,messages_ready,messages_unacknowledged,consumers";

/** Reads one consistent-enough snapshot of a broker over the management API (read-only GETs). */
export async function fetchSnapshot(target: ManagementTarget, fetchImpl: typeof fetch = fetch): Promise<Snapshot> {
  const base = new URL(target.url);
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("management URL must be http(s)");
  const root = base.href.replace(/\/+$/, "");
  const auth = `Basic ${Buffer.from(`${target.username}:${target.password}`).toString("base64")}`;
  const get = async <T>(path: string, schema: z.ZodType<T>): Promise<T> => {
    const res = await fetchImpl(`${root}/api${path}`, {
      headers: { authorization: auth, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(target.timeoutMs ?? 10_000),
    });
    if (res.status === 401) throw new Error("RabbitMQ rejected the credentials (401)");
    if (!res.ok) throw new Error(`RabbitMQ management API ${path} -> HTTP ${res.status}`);
    return schema.parse(await res.json());
  };
  const [overview, nodes, queues, exchanges, consumers, policies] = await Promise.all([
    get("/overview", Overview),
    get("/nodes", z.array(NodeSchema)),
    get(`/queues?columns=${QUEUE_COLUMNS}`, z.array(QueueSchema)),
    get("/exchanges?columns=name,vhost", z.array(ExchangeSchema)),
    get("/consumers", z.array(ConsumerSchema)),
    get("/policies", z.array(PolicySchema)),
  ]);
  return {
    capturedAt: new Date().toISOString(),
    broker: { version: overview.rabbitmq_version, clusterName: overview.cluster_name },
    nodes,
    queues,
    exchanges,
    consumers,
    policies,
  };
}
