/**
 * Validra — Agent workflow routes (LangGraph) — auth required, user-scoped.
 *
 * POST /workflows                  { cluster_id }          start (or return the active run)
 * GET  /workflows?cluster_id=                              list runs
 * GET  /workflows/:id                                      status + pending interrupt payload
 * POST /workflows/:id/resume       evidence: { action }    review: { decision, publish_document_ids?, integration_id?, regenerate_document_ids?, notes? }
 * POST /workflows/:id/retry                                bounded manual retry of a failed run
 * POST /workflows/:id/cancel
 * GET  /workflows/:id/governance                           AI requests / receipts for this run
 */

import { Router, Request, Response, NextFunction } from 'express';
import { requireAuth } from '../middleware/auth';
import { cancelRun, getRun, listRuns, resumeRun, retryRun, startRun } from '../services/agent/runService';
import { getGovernanceSummary } from '../services/governance/invocations';
import { BadRequestError } from '../utils/errors';

export const workflowsRouter = Router();
workflowsRouter.use(requireAuth);

const route =
  (handler: (req: Request, res: Response) => Promise<unknown>) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const out = await handler(req, res);
      if (!res.headersSent) res.json(out);
    } catch (err) {
      next(err);
    }
  };

const UUID = /^[0-9a-f-]{36}$/i;
function runId(req: Request): string {
  const id = req.params['id'];
  if (!id || !UUID.test(id)) throw new BadRequestError('Invalid workflow id');
  return id;
}

workflowsRouter.post(
  '/',
  route(async (req, res) => {
    const clusterId = (req.body ?? {})['cluster_id'];
    if (typeof clusterId !== 'string' || !UUID.test(clusterId)) throw new BadRequestError("'cluster_id' is required");
    const { run, created } = await startRun(req.userId!, clusterId);
    res.status(created ? 202 : 200).json({ run, created });
  }),
);

workflowsRouter.get(
  '/',
  route(async (req) => ({ runs: await listRuns(req.userId!, typeof req.query['cluster_id'] === 'string' ? req.query['cluster_id'] : undefined) })),
);

workflowsRouter.get('/:id', route(async (req) => ({ run: await getRun(runId(req), req.userId!) })));
workflowsRouter.post('/:id/resume', route(async (req) => ({ run: await resumeRun(runId(req), req.userId!, (req.body ?? {}) as Record<string, unknown>) })));
workflowsRouter.post('/:id/retry', route(async (req) => ({ run: await retryRun(runId(req), req.userId!) })));
workflowsRouter.post('/:id/cancel', route(async (req) => ({ run: await cancelRun(runId(req), req.userId!) })));
workflowsRouter.get(
  '/:id/governance',
  route(async (req) => {
    const id = runId(req);
    await getRun(id, req.userId!); // ownership
    return getGovernanceSummary(req.userId!, id);
  }),
);
