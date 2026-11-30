import type { Consumer, Node, Policy, Queue, Snapshot } from "../snapshot/schema.js";
import type { Finding, Rule } from "./types.js";

const appliesToQueue = (p: Policy, q: Queue) =>
  p.vhost === q.vhost &&
  ["all", "queues", `${q.type}_queues`].includes(p["apply-to"]) &&
  (() => {
    try {
      return new RegExp(p.pattern).test(q.name);
    } catch {
      return false;
    }
  })();

/**
 * A queue argument (`x-<key>`), else the key from its effective policy. The management API can report the
 * effective policy late, so the highest-priority matching policy from the snapshot is the fallback.
 */
export function setting(q: Queue, key: string, policies: Policy[] = []): unknown {
  const direct = q.arguments[`x-${key}`] ?? q.effective_policy_definition?.[key];
  if (direct !== undefined) return direct;
  const policy = policies.filter((p) => appliesToQueue(p, q)).sort((a, b) => b.priority - a.priority)[0];
  return policy?.definition[key];
}

/** Escapes a queue name for a policy pattern. */
const exact = (name: string) => `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;

const isDeadLetterQueue = (q: Queue) => /(^|[._-])(dlq|dlx|dead|deadletter|error|errors|parking|retry)([._-]|$)/i.test(q.name);
const isAppQueue = (q: Queue) => q.durable && !q.auto_delete && !q.exclusive && q.type !== "stream" && !q.name.startsWith("amq.");
const vhostFlag = (vhost: string) => (vhost === "/" ? "" : ` -p ${vhost}`);
const queueRef = (q: Queue) => ({ kind: "queue" as const, vhost: q.vhost, name: q.name });
const pct = (used: number, total: number) => Math.round((used / total) * 100);

function consumersByQueue(s: Snapshot) {
  const map = new Map<string, Consumer[]>();
  for (const c of s.consumers) {
    const key = `${c.queue.vhost}\u0000${c.queue.name}`;
    map.set(key, [...(map.get(key) ?? []), c]);
  }
  return (q: Queue) => map.get(`${q.vhost}\u0000${q.name}`) ?? [];
}

const queueRule = (
  id: string,
  description: string,
  check: (q: Queue, s: Snapshot, t: Parameters<Rule["check"]>[1]) => Finding | null,
): Rule => ({
  id,
  description,
  check: (s, t) => s.queues.flatMap((q) => check(q, s, t) ?? []),
});

const nodeRule = (id: string, description: string, check: (n: Node, t: Parameters<Rule["check"]>[1]) => Finding | null): Rule => ({
  id,
  description,
  check: (s, t) => s.nodes.flatMap((n) => check(n, t) ?? []),
});

export const RULES: readonly Rule[] = [
  queueRule("dlx-missing", "Durable queues should dead-letter rejected or expired messages instead of dropping them.", (q, s) => {
    if (!isAppQueue(q) || isDeadLetterQueue(q) || setting(q, "dead-letter-exchange", s.policies)) return null;
    return {
      ruleId: "dlx-missing",
      severity: "warning",
      resource: queueRef(q),
      title: `Queue ${q.name} has no dead-letter exchange`,
      evidence: { type: q.type, policy: q.policy ?? null },
      recommendation:
        "Rejected, expired and over-limit messages are silently dropped. Route them to a dead-letter exchange so failures can be inspected and replayed.",
      fix: `rabbitmqctl set_policy${vhostFlag(q.vhost)} dlx-${q.name} '${exact(q.name)}' '{"dead-letter-exchange":"dlx"}' --apply-to queues`,
    };
  }),

  {
    id: "dlx-target-missing",
    description: "A dead-letter exchange must exist, or dead-lettered messages are lost.",
    check: (s) => {
      const exchanges = new Set(s.exchanges.map((e) => `${e.vhost}\u0000${e.name}`));
      return s.queues.flatMap((q): Finding[] => {
        const dlx = setting(q, "dead-letter-exchange", s.policies);
        if (typeof dlx !== "string" || dlx === "" || exchanges.has(`${q.vhost}\u0000${dlx}`)) return [];
        return [
          {
            ruleId: "dlx-target-missing",
            severity: "critical",
            resource: queueRef(q),
            title: `Queue ${q.name} dead-letters to missing exchange ${dlx}`,
            evidence: { deadLetterExchange: dlx },
            recommendation:
              "Dead-lettered messages are dropped because the exchange does not exist. Declare it and bind a dead-letter queue to it.",
            fix: `rabbitmqadmin${vhostFlag(q.vhost).replace("-p", "--vhost")} declare exchange name=${dlx} type=fanout durable=true`,
          },
        ];
      });
    },
  },

  queueRule("backlog-no-consumers", "Ready messages with no consumer usually mean a stopped or crashed service.", (q, _s, t) => {
    if (!isAppQueue(q) || isDeadLetterQueue(q) || q.consumers > 0 || q.messages_ready < t.backlog) return null;
    return {
      ruleId: "backlog-no-consumers",
      severity: "critical",
      resource: queueRef(q),
      title: `Queue ${q.name} has ${q.messages_ready} ready messages and no consumers`,
      evidence: { messagesReady: q.messages_ready, consumers: 0 },
      recommendation: "Check the service that consumes this queue. If the queue is obsolete, delete it so it stops collecting messages.",
    };
  }),

  queueRule("dead-letter-backlog", "Messages piling up in a dead-letter queue are failures nobody is handling.", (q, _s, t) => {
    if (!isDeadLetterQueue(q) || q.messages_ready < t.backlog) return null;
    return {
      ruleId: "dead-letter-backlog",
      severity: "warning",
      resource: queueRef(q),
      title: `Dead-letter queue ${q.name} holds ${q.messages_ready} messages`,
      evidence: { messagesReady: q.messages_ready },
      recommendation: "Inspect the dead-lettered messages, fix the cause, then replay or purge them. Alert on this queue's depth.",
    };
  }),

  queueRule("queue-unbounded", "Queues without a length limit can grow until the broker hits its memory or disk alarm.", (q, s, t) => {
    if (!isAppQueue(q) || setting(q, "max-length", s.policies) !== undefined || setting(q, "max-length-bytes", s.policies) !== undefined)
      return null;
    const backlog = q.messages_ready >= t.backlog;
    return {
      ruleId: "queue-unbounded",
      severity: backlog ? "warning" : "info",
      resource: queueRef(q),
      title: `Queue ${q.name} has no length limit${backlog ? ` and ${q.messages_ready} ready messages` : ""}`,
      evidence: { messagesReady: q.messages_ready },
      recommendation: "Set max-length (with overflow reject-publish or dead-letter) so one stuck consumer cannot take the broker down.",
      fix: `rabbitmqctl set_policy${vhostFlag(q.vhost)} limit-${q.name} '${exact(q.name)}' '{"max-length":100000,"overflow":"reject-publish"}' --apply-to queues`,
    };
  }),

  queueRule("unacked-high", "Many unacknowledged messages point at slow or stuck consumers.", (q, _s, t) => {
    if (q.messages_unacknowledged < t.unacked) return null;
    return {
      ruleId: "unacked-high",
      severity: "warning",
      resource: queueRef(q),
      title: `Queue ${q.name} has ${q.messages_unacknowledged} unacknowledged messages`,
      evidence: { messagesUnacknowledged: q.messages_unacknowledged, consumers: q.consumers },
      recommendation: "Consumers are holding messages without acking. Lower prefetch, check for hung handlers, and set a consumer timeout.",
    };
  }),

  {
    id: "prefetch",
    description: "Manual-ack consumers need a bounded prefetch; auto-ack consumers lose messages on crash.",
    check: (s, t) => {
      const forQueue = consumersByQueue(s);
      return s.queues.flatMap((q): Finding[] => {
        const consumers = forQueue(q);
        const unlimited = consumers.filter((c) => c.ack_required && c.prefetch_count === 0).length;
        const tooHigh = consumers.filter((c) => c.prefetch_count > t.maxPrefetch).length;
        const autoAck = isAppQueue(q) ? consumers.filter((c) => !c.ack_required).length : 0;
        const out: Finding[] = [];
        if (unlimited)
          out.push({
            ruleId: "prefetch-unlimited",
            severity: "critical",
            resource: queueRef(q),
            title: `${unlimited} consumer(s) on ${q.name} have unlimited prefetch`,
            evidence: { consumers: unlimited, prefetch: 0 },
            recommendation:
              "With prefetch 0 the broker pushes the whole backlog into one consumer's memory. Call basic.qos with a bounded prefetch (start with 10–50).",
            fix: "channel.prefetch(20) // before channel.consume(...)",
          });
        if (tooHigh)
          out.push({
            ruleId: "prefetch-too-high",
            severity: "warning",
            resource: queueRef(q),
            title: `${tooHigh} consumer(s) on ${q.name} have prefetch above ${t.maxPrefetch}`,
            evidence: { consumers: tooHigh, maxPrefetch: t.maxPrefetch },
            recommendation: "Very high prefetch defeats load balancing between consumers and delays redelivery after a crash.",
          });
        if (autoAck)
          out.push({
            ruleId: "auto-ack",
            severity: "warning",
            resource: queueRef(q),
            title: `${autoAck} consumer(s) on durable queue ${q.name} use automatic acknowledgements`,
            evidence: { consumers: autoAck },
            recommendation: "Auto-ack loses in-flight messages when a consumer crashes. Use manual acks with a bounded prefetch.",
          });
        return out;
      });
    },
  },

  {
    id: "classic-on-cluster",
    description: "On a multi-node cluster, durable classic queues are not replicated; quorum queues are.",
    check: (s) =>
      s.nodes.length < 2
        ? []
        : s.queues
            .filter((q) => isAppQueue(q) && q.type === "classic")
            .map((q) => ({
              ruleId: "classic-on-cluster",
              severity: "info" as const,
              resource: queueRef(q),
              title: `Queue ${q.name} is a classic queue on a ${s.nodes.length}-node cluster`,
              evidence: { nodes: s.nodes.length },
              recommendation: "Classic queues live on one node and are lost if it fails. Migrate durable queues to quorum queues.",
            })),
  },

  nodeRule("node-down", "Every cluster node should be running.", (n) =>
    n.running
      ? null
      : {
          ruleId: "node-down",
          severity: "critical",
          resource: { kind: "node", name: n.name },
          title: `Node ${n.name} is not running`,
          evidence: { running: false },
          recommendation: "Restart the node and check its logs. Queues hosted only on it are unavailable.",
        },
  ),

  nodeRule("memory", "Memory use should stay well below the high watermark.", (n, t) => {
    if (n.mem_alarm)
      return {
        ruleId: "memory-alarm",
        severity: "critical",
        resource: { kind: "node", name: n.name },
        title: `Memory alarm on ${n.name}: publishers are blocked`,
        evidence: { memUsed: n.mem_used ?? null, memLimit: n.mem_limit ?? null },
        recommendation:
          "Drain backlogs, bound queue lengths and check for unlimited prefetch, then raise the watermark only if the host has headroom.",
      };
    if (n.mem_used && n.mem_limit && n.mem_used / n.mem_limit >= t.resourceRatio)
      return {
        ruleId: "memory-high",
        severity: "warning",
        resource: { kind: "node", name: n.name },
        title: `${n.name} uses ${pct(n.mem_used, n.mem_limit)}% of its memory limit`,
        evidence: { memUsed: n.mem_used, memLimit: n.mem_limit },
        recommendation: "The node is close to its memory alarm, which blocks all publishers. Find the largest queues and bound them.",
      };
    return null;
  }),

  nodeRule("disk", "Free disk should stay well above the disk alarm limit.", (n) => {
    if (n.disk_free_alarm)
      return {
        ruleId: "disk-alarm",
        severity: "critical",
        resource: { kind: "node", name: n.name },
        title: `Disk alarm on ${n.name}: publishers are blocked`,
        evidence: { diskFree: n.disk_free ?? null, diskFreeLimit: n.disk_free_limit ?? null },
        recommendation: "Free disk space or drain queues. Persistent messages and quorum logs need room to write.",
      };
    if (n.disk_free && n.disk_free_limit && n.disk_free < n.disk_free_limit * 2)
      return {
        ruleId: "disk-low",
        severity: "warning",
        resource: { kind: "node", name: n.name },
        title: `${n.name} has less than twice its disk limit free`,
        evidence: { diskFree: n.disk_free, diskFreeLimit: n.disk_free_limit },
        recommendation: "The node will soon raise a disk alarm and block publishers.",
      };
    return null;
  }),

  nodeRule("file-descriptors", "File descriptors bound how many connections a node can hold.", (n, t) => {
    if (!n.fd_used || !n.fd_total || n.fd_used / n.fd_total < t.resourceRatio) return null;
    return {
      ruleId: "file-descriptors-high",
      severity: "warning",
      resource: { kind: "node", name: n.name },
      title: `${n.name} uses ${pct(n.fd_used, n.fd_total)}% of its file descriptors`,
      evidence: { fdUsed: n.fd_used, fdTotal: n.fd_total },
      recommendation: "New connections will be refused. Look for connection leaks (one connection per request) and raise the ulimit.",
    };
  }),
];
