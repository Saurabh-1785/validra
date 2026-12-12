/**
 * Validra — Global Error Handler Middleware
 *
 * Catches all errors passed to next(err) and returns consistent
 * JSON error responses.
 */

import { Request, Response, NextFunction } from 'express';
import { HttpError } from '../utils/errors';
import { AiError } from '../services/ai/retry';

const AI_ERROR_STATUS: Record<string, number> = {
  rate_limited: 429,
  quota_exhausted: 429,
  budget_exceeded: 409,
  security_rejected: 422,
  spend_limited: 429,
  invalid_request: 502,
  invalid_output: 502,
  auth: 502,
  gateway_unavailable: 503,
  transient: 503,
  unknown: 502,
};

const CONNECTION_ERROR_TERMS = [
  'Name or service not known',
  'Connection refused',
  'ConnectError',
  'ECONNREFUSED',
  'ENOTFOUND',
  'Service Unavailable',
];

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ detail: err.message });
    return;
  }

  if (err instanceof AiError) {
    res.status(AI_ERROR_STATUS[err.kind] ?? 502).json({ detail: err.message, ai_error: err.kind });
    return;
  }

  // multer file-size errors etc.
  if ((err as { code?: string }).code === 'LIMIT_FILE_SIZE') {
    res.status(413).json({ detail: 'Uploaded file is too large' });
    return;
  }

  const message = err?.message ?? String(err);

  if (CONNECTION_ERROR_TERMS.some((term) => message.includes(term))) {
    console.error('Database unavailable:', message);
    res.status(503).json({ detail: 'Database unavailable. Please try again shortly.' });
    return;
  }

  console.error('Unhandled exception:', err);
  res.status(500).json({ detail: `Internal server error: ${message}` });
}
