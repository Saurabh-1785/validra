/**
 * Validra — Intelligence & Decision Routes — auth required, user-scoped.
 *
 * GET   /intelligence/dashboard                         — Founder Decision Dashboard (RICE + evidence + ROI)
 * GET   /intelligence/clusters/:clusterId/evidence      — Explainable AI & evidence traceability
 * PATCH /intelligence/clusters/:clusterId/rice          — Override RICE effort/impact estimate
 * GET   /intelligence/clusters/:clusterId/devils-advocate — Fetch existing AI Decision Challenger report
 * POST  /intelligence/clusters/:clusterId/devils-advocate — Run AI Decision Challenger (?refresh=true)
 * GET   /intelligence/time-savings                      — Workspace time-saving analytics
 * POST  /intelligence/time-savings/calculate            — Controlled experiment time-saving calculator
 */

import { Router, Request, Response, NextFunction } from 'express';
import { requireAuth } from '../middleware/auth';
import {
  calculateTimeSavings,
  computeWorkspaceTimeSavings,
  EffortLevel,
  getClusterEvidence,
  getDevilsAdvocate,
  getFounderDashboard,
  runDevilsAdvocate,
  updateClusterRiceOverride,
} from '../services/decisionService';
import { BadRequestError } from '../utils/errors';

export const intelligenceRouter = Router();
intelligenceRouter.use(requireAuth);

type Handler = (req: Request) => Promise<unknown> | unknown;

function route(handler: Handler) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.json(await handler(req));
    } catch (err) {
      next(err);
    }
  };
}

intelligenceRouter.get(
  '/dashboard',
  route((req) => getFounderDashboard(req.userId!)),
);

intelligenceRouter.get(
  '/clusters/:clusterId/evidence',
  route((req) => getClusterEvidence(req.params['clusterId']!, req.userId!)),
);

intelligenceRouter.patch(
  '/clusters/:clusterId/rice',
  route((req) => {
    const body = (req.body ?? {}) as { effort_level?: EffortLevel; impact?: number };
    return updateClusterRiceOverride(req.params['clusterId']!, req.userId!, {
      effort_level: body.effort_level,
      impact: body.impact,
    });
  }),
);

intelligenceRouter.get(
  '/clusters/:clusterId/devils-advocate',
  route(async (req) => ({
    report: await getDevilsAdvocate(req.params['clusterId']!, req.userId!),
  })),
);

intelligenceRouter.post(
  '/clusters/:clusterId/devils-advocate',
  route((req) =>
    runDevilsAdvocate(req.params['clusterId']!, req.userId!, req.query['refresh'] === 'true'),
  ),
);

intelligenceRouter.get(
  '/time-savings',
  route((req) => computeWorkspaceTimeSavings(req.userId!)),
);

intelligenceRouter.post(
  '/time-savings/calculate',
  route((req) => {
    const body = (req.body ?? {}) as { manual_minutes?: number; validra_minutes?: number };
    const manual = Number(body.manual_minutes);
    const validra = Number(body.validra_minutes);
    if (!Number.isFinite(manual) || manual <= 0) {
      throw new BadRequestError("'manual_minutes' must be a positive number");
    }
    if (!Number.isFinite(validra) || validra <= 0) {
      throw new BadRequestError("'validra_minutes' must be a positive number");
    }
    return calculateTimeSavings(manual, validra);
  }),
);
