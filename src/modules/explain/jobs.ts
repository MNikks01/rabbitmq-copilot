import type { Metrics } from "../../lib/metrics.js";
import type { ExplainProvider } from "./provider.js";
import type { ExplainRepository } from "./repository.js";

type Log = { warn(o: object, m: string): void };

const MAX_ATTEMPTS = 3;

/** Explains pending analyses. A failed call goes back to the queue, up to three attempts in total. */
export async function runExplainJobs(
  store: Pick<ExplainRepository, "claim" | "finish">,
  provider: ExplainProvider | null,
  metrics: Metrics,
  log: Log,
  batch = 3,
): Promise<number> {
  if (!provider) return 0;
  const jobs = await store.claim(batch);
  for (const job of jobs) {
    try {
      const result = await metrics.track("anthropic", () => provider.explain(job.report));
      await store.finish(job.id, result);
      metrics.explanations.inc({ status: result.status });
    } catch (err) {
      await store.finish(job.id, { status: job.attempts >= MAX_ATTEMPTS ? "failed" : "pending" });
      metrics.explanations.inc({ status: "error" });
      log.warn({ analysisId: job.id, attempt: job.attempts, err: (err as Error).message }, "explanation failed");
    }
  }
  return jobs.length;
}
