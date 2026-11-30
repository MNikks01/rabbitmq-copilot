import type pg from "pg";
import type { Report } from "../rules/engine.js";

export type ExplanationStatus = "disabled" | "not_needed" | "pending" | "running" | "done" | "failed" | "refused";

export interface AnalysisSummary {
  id: string;
  source: string;
  score: number;
  counts: { critical: number; warning: number; info: number };
  explanationStatus: ExplanationStatus;
  createdAt: string;
}

export interface Analysis extends AnalysisSummary {
  report: Report;
  explanation: string | null;
}

/** Row shape as node-postgres returns it. */
interface AnalysisRow {
  id: string;
  source: string;
  score: number;
  critical: number;
  warning: number;
  info: number;
  explanation_status: ExplanationStatus;
  created_at: Date;
  report?: Report;
  explanation?: string | null;
}

const summary = (r: AnalysisRow): AnalysisSummary => ({
  id: r.id,
  source: r.source,
  score: r.score,
  counts: { critical: r.critical, warning: r.warning, info: r.info },
  explanationStatus: r.explanation_status,
  createdAt: r.created_at.toISOString(),
});

/** Analyses are owned by the API key that created them; every read is scoped to that key. */
export class AnalysisRepository {
  constructor(readonly pool: pg.Pool) {}

  async create(keyId: number, source: string, report: Report, explanationStatus: ExplanationStatus): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO analyses (api_key_id, source, score, critical, warning, info, report, explanation_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [keyId, source, report.score, report.counts.critical, report.counts.warning, report.counts.info, report, explanationStatus],
    );
    return rows[0]!.id;
  }

  async get(keyId: number, id: string): Promise<Analysis | undefined> {
    const { rows } = await this.pool.query<AnalysisRow>("SELECT * FROM analyses WHERE id = $1 AND api_key_id = $2", [id, keyId]);
    const r = rows[0];
    return r?.report ? { ...summary(r), report: r.report, explanation: r.explanation ?? null } : undefined;
  }

  async list(keyId: number, page: { limit: number; offset: number }): Promise<AnalysisSummary[]> {
    const { rows } = await this.pool.query<AnalysisRow>(
      `SELECT id, source, score, critical, warning, info, explanation_status, created_at FROM analyses
       WHERE api_key_id = $1 ORDER BY created_at DESC, id LIMIT $2 OFFSET $3`,
      [keyId, page.limit, page.offset],
    );
    return rows.map(summary);
  }
}
