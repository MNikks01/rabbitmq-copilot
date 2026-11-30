import { z } from "zod";

/** The subset of the RabbitMQ management API the rules read. Unknown fields are dropped. */
const Settings = z.record(z.string(), z.unknown());

export const QueueSchema = z.object({
  name: z.string().max(255),
  vhost: z.string().max(255),
  type: z.string().default("classic"),
  durable: z.boolean().default(true),
  auto_delete: z.boolean().default(false),
  exclusive: z.boolean().nullish(),
  arguments: Settings.default({}),
  policy: z.string().nullish(),
  // The API returns [] instead of {} when no policy applies.
  effective_policy_definition: z.union([Settings, z.array(z.unknown()).transform((): Record<string, unknown> => ({}))]).nullish(),
  messages_ready: z.number().int().nonnegative().default(0),
  messages_unacknowledged: z.number().int().nonnegative().default(0),
  consumers: z.number().int().nonnegative().default(0),
});

export const NodeSchema = z.object({
  name: z.string(),
  running: z.boolean().default(true),
  mem_used: z.number().nullish(),
  mem_limit: z.number().nullish(),
  mem_alarm: z.boolean().nullish(),
  disk_free: z.number().nullish(),
  disk_free_limit: z.number().nullish(),
  disk_free_alarm: z.boolean().nullish(),
  fd_used: z.number().nullish(),
  fd_total: z.number().nullish(),
});

export const ExchangeSchema = z.object({ name: z.string().max(255), vhost: z.string().max(255) });

export const PolicySchema = z.object({
  name: z.string().max(255),
  vhost: z.string().max(255),
  pattern: z.string().max(1000),
  "apply-to": z.string().default("all"),
  definition: Settings,
  priority: z.number().int().default(0),
});

export const ConsumerSchema = z.object({
  queue: z.object({ name: z.string().max(255), vhost: z.string().max(255) }),
  prefetch_count: z.number().int().nonnegative(),
  ack_required: z.boolean(),
});

export const SnapshotSchema = z.object({
  capturedAt: z.iso.datetime(),
  broker: z.object({ version: z.string().max(64).nullish(), clusterName: z.string().max(255).nullish() }),
  nodes: z.array(NodeSchema).max(100),
  queues: z.array(QueueSchema).max(50_000),
  exchanges: z.array(ExchangeSchema).max(50_000),
  consumers: z.array(ConsumerSchema).max(100_000),
  policies: z.array(PolicySchema).max(10_000).default([]),
});

export type Snapshot = z.infer<typeof SnapshotSchema>;
export type Queue = z.infer<typeof QueueSchema>;
export type Node = z.infer<typeof NodeSchema>;
export type Consumer = z.infer<typeof ConsumerSchema>;
export type Policy = z.infer<typeof PolicySchema>;
