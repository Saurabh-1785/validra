/**
 * Validra — Learning & Evaluation routes — auth required, user-scoped.
 *
 * GET    /learning/summary
 * GET    /learning/corrections
 * POST   /learning/corrections/consent        { ids, consent }   (consent=false withdraws)
 * DELETE /learning/corrections/:id
 * POST   /learning/corrections/:id/promote                        approved, train-split → reference example
 * POST   /learning/datasets                    { format? }        create versioned export (download in response)
 * GET    /learning/datasets
 * GET    /learning/datasets/:id/download                          re-built from still-consented records
 * POST   /learning/datasets/:id/approve-upload { confirm: true }  operator approval (Adaption)
 * POST   /learning/datasets/:id/adaption/estimate                 upload + credit estimate (no run)
 * POST   /learning/datasets/:id/adaption/start  { confirm_credits }
 * GET    /learning/reference-examples
 * POST   /learning/reference-examples/:id/review { approve }
 * POST   /learning/evaluations                                    run held-out baseline vs reference examples
 * GET    /learning/evaluations
 * POST   /learning/evaluations/:id/score        { correction_id, score, note? }
 */

import { Router, Request, Response, NextFunction } from 'express';
import { requireAuth } from '../middleware/auth';
import settings, { integrationStatus } from '../config';
import {
  createDatasetVersion,
  deleteCorrection,
  getDatasetVersion,
  isExportable,
  listCorrections,
  listDatasetVersions,
  listReferenceExamples,
  promoteCorrection,
  rebuildDatasetContent,
  reviewReferenceExample,
  setConsent,
} from '../services/learning/datasets';
import { approveUpload, startAdaptation, uploadAndEstimate } from '../services/adaption/jobs';
import { listEvaluations, runEvaluation, scoreEvaluation } from '../services/learning/evaluation';
import { BadRequestError } from '../utils/errors';

export const learningRouter = Router();
learningRouter.use(requireAuth);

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

const id = (req: Request): string => {
  const v = req.params['id'];
  if (!v || !/^[0-9a-f-]{36}$/i.test(v)) throw new BadRequestError('Invalid id');
  return v;
};

learningRouter.get(
  '/summary',
  route(async (req) => {
    const corrections = await listCorrections(req.userId!);
    const [datasets, refs, evals] = await Promise.all([listDatasetVersions(req.userId!), listReferenceExamples(req.userId!), listEvaluations(req.userId!)]);
    return {
      corrections: {
        total: corrections.length,
        approved_with_edits: corrections.filter((c) => c['review_outcome'] === 'approved_with_edits').length,
        rejected: corrections.filter((c) => c['review_outcome'] === 'rejected').length,
        consented: corrections.filter((c) => c['consent'] === true && c['withdrawn'] !== true).length,
        exportable: corrections.filter(isExportable).length,
        heldout: corrections.filter((c) => c['split'] === 'heldout').length,
      },
      datasets: datasets.length,
      reference_examples: { approved: refs.filter((r) => r['status'] === 'approved').length, candidates: refs.filter((r) => r['status'] === 'candidate').length },
      reference_examples_in_prompts: settings.referenceExamplesEnabled,
      evaluations: evals.length,
      adaption: integrationStatus().adaption,
    };
  }),
);

learningRouter.get('/corrections', route(async (req) => ({ corrections: await listCorrections(req.userId!) })));
learningRouter.post(
  '/corrections/consent',
  route(async (req) => {
    const { ids, consent } = (req.body ?? {}) as { ids?: string[]; consent?: unknown };
    if (typeof consent !== 'boolean') throw new BadRequestError("'consent' must be true or false");
    return { updated: await setConsent(req.userId!, ids ?? [], consent) };
  }),
);
learningRouter.delete('/corrections/:id', route(async (req) => { await deleteCorrection(req.userId!, id(req)); return { deleted: true }; }));
learningRouter.post('/corrections/:id/promote', route(async (req) => ({ reference_example: await promoteCorrection(req.userId!, id(req)) })));

learningRouter.post(
  '/datasets',
  route(async (req) => {
    const format = (req.body ?? {})['format'] === 'csv' ? 'csv' : 'jsonl';
    const { version, content } = await createDatasetVersion(req.userId!, format);
    return { dataset: version, content };
  }),
);
learningRouter.get('/datasets', route(async (req) => ({ datasets: await listDatasetVersions(req.userId!) })));
learningRouter.get(
  '/datasets/:id/download',
  route(async (req, res) => {
    const version = await getDatasetVersion(req.userId!, id(req));
    const { content } = await rebuildDatasetContent(req.userId!, version);
    const ext = version['format'] === 'csv' ? 'csv' : 'jsonl';
    res.setHeader('Content-Type', ext === 'csv' ? 'text/csv' : 'application/x-ndjson');
    res.setHeader('Content-Disposition', `attachment; filename="${String(version['label']).replace(/[^a-z0-9._-]/gi, '_')}.${ext}"`);
    res.send(content);
  }),
);
learningRouter.post('/datasets/:id/approve-upload', route(async (req) => ({ dataset: await approveUpload(req.userId!, id(req), (req.body ?? {})['confirm']) })));
learningRouter.post('/datasets/:id/adaption/estimate', route(async (req) => ({ dataset: await uploadAndEstimate(req.userId!, id(req)) })));
learningRouter.post('/datasets/:id/adaption/start', route(async (req) => ({ dataset: await startAdaptation(req.userId!, id(req), (req.body ?? {})['confirm_credits']) })));

learningRouter.get('/reference-examples', route(async (req) => ({ reference_examples: await listReferenceExamples(req.userId!) })));
learningRouter.post(
  '/reference-examples/:id/review',
  route(async (req) => {
    const approve = (req.body ?? {})['approve'];
    if (typeof approve !== 'boolean') throw new BadRequestError("'approve' must be true or false");
    return { reference_example: await reviewReferenceExample(req.userId!, id(req), approve) };
  }),
);

learningRouter.post('/evaluations', route(async (req) => ({ evaluations: await runEvaluation(req.userId!) })));
learningRouter.get('/evaluations', route(async (req) => ({ evaluations: await listEvaluations(req.userId!) })));
learningRouter.post(
  '/evaluations/:id/score',
  route(async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b['correction_id'] !== 'string') throw new BadRequestError("'correction_id' is required");
    return { evaluation: await scoreEvaluation(req.userId!, id(req), b['correction_id'] as string, b['score'], b['note']) };
  }),
);
