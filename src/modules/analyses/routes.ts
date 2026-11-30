import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { RULES } from "../rules/rules.js";
import { SnapshotSchema } from "../snapshot/schema.js";
import type { AnalysisService } from "./service.js";

const ThresholdsSchema = z
  .object({
    backlog: z.number().int().min(1).max(10_000_000),
    unacked: z.number().int().min(1).max(10_000_000),
    maxPrefetch: z.number().int().min(1).max(65_535),
    resourceRatio: z.number().gt(0).lt(1),
  })
  .partial();
const CreateBody = z.object({
  source: z.string().trim().min(1).max(200).default("api"),
  snapshot: SnapshotSchema,
  thresholds: ThresholdsSchema.optional(),
});
const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});
const IdParams = z.object({ id: z.uuid() });

export function analysisRoutes(deps: {
  service: AnalysisService;
  authenticate: RequestHandler;
  idempotency: RequestHandler;
  analyseLimit: RequestHandler;
}): Router {
  const { service } = deps;
  const router = Router();

  router.get("/v1/rules", (_req, res) => void res.json({ rules: RULES.map((r) => ({ id: r.id, description: r.description })) }));

  router.post("/v1/analyses", deps.analyseLimit, deps.authenticate, deps.idempotency, async (req, res) => {
    const body = CreateBody.parse(req.body);
    const result = await service.create(res.locals.apiKeyId!, body.source, body.snapshot, body.thresholds);
    res.status(201).json({ id: result.id, source: body.source, explanationStatus: result.explanationStatus, ...result.report });
  });

  router.get("/v1/analyses", deps.authenticate, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, analyses: await service.list(res.locals.apiKeyId!, page) });
  });

  router.get("/v1/analyses/:id", deps.authenticate, async (req, res) => {
    const params = IdParams.safeParse(req.params);
    const analysis = params.success ? await service.get(res.locals.apiKeyId!, params.data.id) : undefined;
    if (!analysis) return void res.status(404).json({ error: "Not found" });
    res.json(analysis);
  });

  return router;
}
