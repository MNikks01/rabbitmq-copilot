import { analyse, type Report } from "../rules/engine.js";
import type { Thresholds } from "../rules/types.js";
import type { Snapshot } from "../snapshot/schema.js";
import type { AnalysisRepository, ExplanationStatus } from "./repository.js";

/** Runs the rules on a snapshot and stores the report; queues an explanation when there is something to explain. */
export class AnalysisService {
  constructor(
    private readonly repo: Pick<AnalysisRepository, "create" | "get" | "list">,
    private readonly explanationsEnabled: boolean,
  ) {}

  async create(
    keyId: number,
    source: string,
    snapshot: Snapshot,
    thresholds?: Partial<Thresholds>,
  ): Promise<{ id: string; report: Report; explanationStatus: ExplanationStatus }> {
    const report = analyse(snapshot, thresholds);
    const explanationStatus: ExplanationStatus = !this.explanationsEnabled ? "disabled" : report.findings.length ? "pending" : "not_needed";
    const id = await this.repo.create(keyId, source, report, explanationStatus);
    return { id, report, explanationStatus };
  }

  get(keyId: number, id: string) {
    return this.repo.get(keyId, id);
  }

  list(keyId: number, page: { limit: number; offset: number }) {
    return this.repo.list(keyId, page);
  }
}
