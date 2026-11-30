import type pg from "pg";
import type { Report } from "../rules/engine.js";

export interface ExplainJob {
  id: string;
  report: Report;
  attempts: number;
}

interface JobRow {
  id: string;
  report: Report;
  explanation_attempts: number;
}

/** Postgres-backed explanation queue (FOR UPDATE SKIP LOCKED); a job stuck for 10 minutes is reclaimed. */
export class ExplainRepository {
  constructor(readonly pool: pg.Pool) {}

  async claim(limit: number): Promise<ExplainJob[]> {
    const { rows } = await this.pool.query<JobRow>(
      `UPDATE analyses SET explanation_status = 'running', explanation_started_at = now(), explanation_attempts = explanation_attempts + 1
       WHERE id IN (
         SELECT id FROM analyses
         WHERE explanation_status = 'pending' OR (explanation_status = 'running' AND explanation_started_at < now() - interval '10 minutes')
         ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING id, report, explanation_attempts`,
      [limit],
    );
    return rows.map((r) => ({ id: r.id, report: r.report, attempts: r.explanation_attempts }));
  }

  async finish(id: string, result: { status: "done" | "refused" | "failed" | "pending"; text?: string }) {
    await this.pool.query("UPDATE analyses SET explanation_status = $2, explanation = COALESCE($3, explanation) WHERE id = $1", [
      id,
      result.status,
      result.text ?? null,
    ]);
  }
}
