/**
 * Validra — System routes — auth required.
 *
 * GET /system/integrations  configuration state of every optional integration
 *                           (enabled / disabled / misconfigured; never secrets)
 * GET /system/governance    AI request counts, tokens, cache, security events,
 *                           receipt status for the signed-in user
 */

import { Router, Request, Response, NextFunction } from 'express';
import { requireAuth } from '../middleware/auth';
import { integrationStatus } from '../config';
import { getGovernanceSummary } from '../services/governance/invocations';
import { checkpointMode } from '../services/agent/checkpointer';

export const systemRouter = Router();
systemRouter.use(requireAuth);

systemRouter.get('/integrations', (_req: Request, res: Response) => {
  res.json({ integrations: integrationStatus(), checkpoint_mode: checkpointMode() });
});

systemRouter.get('/governance', async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await getGovernanceSummary(req.userId!));
  } catch (err) {
    next(err);
  }
});
