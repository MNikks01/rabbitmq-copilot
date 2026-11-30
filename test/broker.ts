import amqp from "amqplib";

const VHOST = "%2F";

// The guest user only works over loopback; CI passes a real user.
export const BROKER_USER = process.env.RABBITMQ_TEST_USER ?? "guest";
export const BROKER_PASSWORD = process.env.RABBITMQ_TEST_PASSWORD ?? "guest";

async function mgmt(base: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${BROKER_USER}:${BROKER_PASSWORD}`).toString("base64")}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok && res.status !== 404) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
}

/**
 * Builds a deliberately misconfigured broker:
 * - orders:   classic, no DLX, no limit, 300 ready messages, no consumers
 * - payments: DLX pointing at an exchange that does not exist
 * - emails:   consumer with unlimited prefetch (0)
 * - invoices: quorum, DLX to an existing exchange, max-length policy, consumer with prefetch 20 (healthy)
 * Returns a cleanup function that closes consumers and deletes everything.
 */
export async function seedBroker(mgmtUrl: string, amqpUrl: string) {
  const queues = ["orders", "payments", "emails", "invoices", "invoices.dlq"];
  for (const q of queues) await mgmt(mgmtUrl, "DELETE", `/queues/${VHOST}/${q}`);
  await mgmt(mgmtUrl, "PUT", `/exchanges/${VHOST}/dlx`, { type: "fanout", durable: true });
  await mgmt(mgmtUrl, "PUT", `/queues/${VHOST}/orders`, { durable: true, arguments: { "x-queue-type": "classic" } });
  await mgmt(mgmtUrl, "PUT", `/queues/${VHOST}/payments`, { durable: true, arguments: { "x-dead-letter-exchange": "missing-dlx" } });
  await mgmt(mgmtUrl, "PUT", `/queues/${VHOST}/emails`, { durable: true, arguments: {} });
  await mgmt(mgmtUrl, "PUT", `/queues/${VHOST}/invoices.dlq`, { durable: true, arguments: { "x-queue-type": "quorum" } });
  await mgmt(mgmtUrl, "POST", `/bindings/${VHOST}/e/dlx/q/invoices.dlq`, { routing_key: "" });
  await mgmt(mgmtUrl, "PUT", `/queues/${VHOST}/invoices`, {
    durable: true,
    arguments: { "x-queue-type": "quorum", "x-dead-letter-exchange": "dlx" },
  });
  await mgmt(mgmtUrl, "PUT", `/policies/${VHOST}/invoices-limit`, {
    pattern: "^invoices$",
    definition: { "max-length": 100000 },
    "apply-to": "queues",
  });

  const conn = await amqp.connect(amqpUrl);
  const pub = await conn.createChannel();
  for (let i = 0; i < 300; i++) pub.sendToQueue("orders", Buffer.from(`order-${i}`));
  await pub.close();

  const greedy = await conn.createChannel();
  await greedy.prefetch(0);
  await greedy.consume("emails", () => undefined, { noAck: false });
  const healthy = await conn.createChannel();
  await healthy.prefetch(20);
  await healthy.consume("invoices", (m) => m && healthy.ack(m));

  return async () => {
    await conn.close();
    for (const q of queues) await mgmt(mgmtUrl, "DELETE", `/queues/${VHOST}/${q}`);
    await mgmt(mgmtUrl, "DELETE", `/exchanges/${VHOST}/dlx`);
    await mgmt(mgmtUrl, "DELETE", `/policies/${VHOST}/invoices-limit`);
  };
}
