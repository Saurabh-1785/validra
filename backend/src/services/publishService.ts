/**
 * Validra — Publish Service
 *
 * Orchestrates publishing approved documents to external platforms.
 * Mirrors Python services/publish_service.py.
 */

import { getSupabaseClient } from '../db/supabase';
import { createTicketLink } from './documentService';
import { getOwnedDocument, getOwnedIntegration } from './ownership';
import { BadRequestError, ConflictError, UpstreamError } from '../utils/errors';
import { assertApprovedForPublish } from './approvalService';
import { sha256 } from './ai/evidence';
import { isMissingTableError } from '../db/supabase';

type DbRow = Record<string, unknown>;

const asText = (v: unknown): string => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v));
const asList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)).trim()).filter(Boolean) : [];

/** "### Heading" + bullets, skipped entirely when the list is empty. */
function section(heading: string, items: string[]): string {
  return items.length ? `### ${heading}\n${items.map((i) => `- ${i}`).join('\n')}\n\n` : '';
}
function paragraph(heading: string, text: string): string {
  return text ? `### ${heading}\n${text}\n\n` : '';
}

/**
 * Converts a document into the tracker-neutral shape publishers consume:
 * title, a small-markdown description, priority, labels, and the issue
 * types to try in order (the publisher picks the first the project has).
 */
export function toUniversalFormat(doc: DbRow): DbRow {
  const docType = doc['type'] as string;
  const content = (doc['content'] ?? {}) as DbRow;
  const title = asText(doc['title']) || asText(content['title']);
  const footer = '\nCreated by Validra from customer feedback, after human review.';

  if (docType === 'story') {
    const narrative = [content['user_role'], content['requirement'], content['benefit']].map(asText).filter(Boolean).join(' ');
    return {
      title: title || 'User story',
      description: (
        (narrative ? `${narrative}\n\n` : '') +
        section('Acceptance criteria', asList(content['acceptance_criteria'])) +
        footer
      ).trim(),
      priority: asText(content['priority']) || 'Medium',
      labels: ['validra', 'user-story'],
      issue_types: ['Story', 'Task'],
      assignee: null,
    };
  }

  if (docType === 'task') {
    const storyTitle = asText(content['story_title']);
    const deps = asList(content['dependencies']);
    let description = storyTitle ? `**Story:** ${storyTitle}\n\n` : '';
    description += section('Frontend', asList(content['frontend_tasks']));
    description += section('Backend', asList(content['backend_tasks']));
    description += section('Testing', asList(content['testing_tasks']));
    description += `**Estimated complexity:** ${asText(content['estimated_complexity']) || 'Medium'}\n`;
    if (deps.length) description += `**Depends on:** ${deps.join(', ')}\n`;
    return {
      title: title || 'Technical task',
      description: (description + footer).trim(),
      priority: 'Medium',
      labels: ['validra', 'technical-task'],
      issue_types: ['Task', 'Story'],
      assignee: null,
    };
  }

  if (docType === 'brd') {
    return {
      title: title || 'Business requirements',
      description: (
        paragraph('Problem', asText(content['problem_statement'])) +
        paragraph('Business impact', asText(content['business_impact'])) +
        section('Goals', asList(content['goals'])) +
        section('Stakeholders', asList(content['target_stakeholders'])) +
        section('Success metrics', asList(content['success_metrics'])) +
        footer
      ).trim(),
      priority: 'Medium',
      labels: ['validra', 'brd'],
      issue_types: ['Task', 'Story'],
      assignee: null,
    };
  }

  if (docType === 'prd') {
    return {
      title: title || 'Product requirements',
      description: (
        section('User flows', asList(content['user_flows'])) +
        section('Functional requirements', asList(content['functional_requirements'])) +
        section('Non-functional requirements', asList(content['non_functional_requirements'])) +
        section('Technical constraints', asList(content['technical_constraints'])) +
        section('Milestones', asList(content['milestones'])) +
        footer
      ).trim(),
      priority: 'Medium',
      labels: ['validra', 'prd'],
      issue_types: ['Task', 'Story'],
      assignee: null,
    };
  }

  // Summary or anything else: readable key/value sections instead of raw JSON.
  let description = asText(content['summary'] ?? doc['summary']);
  description = description ? `${description}\n\n` : '';
  for (const [key, value] of Object.entries(content)) {
    if (['title', 'summary'].includes(key)) continue;
    const heading = key.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
    description += Array.isArray(value) ? section(heading, asList(value)) : paragraph(heading, asText(value));
  }
  return {
    title: title || 'Validra document',
    description: (description + footer).trim(),
    priority: asText(content['priority']) || 'Medium',
    labels: ['validra', ...(docType ? [docType] : [])],
    issue_types: ['Task', 'Story'],
    assignee: null,
  };
}

/** Integration types that have a working publisher. */
export const SUPPORTED_PUBLISH_TYPES = ['jira'];

type PublishResult = { external_id: string; external_url: string; external_status: string };

/** Stable identifier for one (document, integration, approved content) publish. */
export function publishOperationId(documentId: string, integrationId: string, contentHash: string): string {
  return sha256(`publish:${documentId}:${integrationId}:${contentHash}`).slice(0, 32);
}
export function reconciliationLabel(operationId: string): string {
  return `validra-op-${operationId.slice(0, 16)}`;
}

/** A pending operation younger than this is treated as in flight, not abandoned. */
const IN_FLIGHT_MS = 2 * 60 * 1000;

async function loadOperation(operationId: string): Promise<DbRow | null> {
  const { data, error } = await getSupabaseClient().from('publish_operations').select('*').eq('operation_id', operationId).maybeSingle();
  if (error) throw Object.assign(new Error(error.message), { pg: error });
  return (data as DbRow) ?? null;
}

async function updateOperation(operationId: string, update: DbRow): Promise<void> {
  const { error } = await getSupabaseClient().from('publish_operations').update(update).eq('operation_id', operationId);
  if (error) console.error(`⚠️ Failed to update publish operation ${operationId}: ${error.message}`);
}

async function recordSuccess(documentId: string, integrationId: string, result: PublishResult): Promise<DbRow> {
  const db = getSupabaseClient();
  await db.from('documents').update({ status: 'published' }).eq('id', documentId);
  try {
    const link = await createTicketLink({
      documentId,
      integrationId,
      externalId: result.external_id,
      externalUrl: result.external_url,
      externalStatus: result.external_status ?? 'Open',
    });
    return { success: true, ticket_link: link, external_url: result.external_url, external_id: result.external_id };
  } catch (err) {
    if (err instanceof ConflictError) {
      return { success: true, already_published: true, external_url: result.external_url, external_id: result.external_id };
    }
    console.error(`⚠️ Ticket ${result.external_id} created but link record failed:`, err);
    return {
      success: true,
      ticket_link: null,
      external_url: result.external_url,
      external_id: result.external_id,
      warning: `Ticket ${result.external_id} was created but its link could not be saved: ${err instanceof Error ? err.message : err}`,
    };
  }
}

/**
 * Publishes an approved document to an integration owned by the user.
 *
 * Safety properties (every entry point — legacy route and LangGraph node):
 *   - assertApprovedForPublish: latest owner approval bound to the CURRENT
 *     content hash; rejected, stale or edited-after-approval documents are blocked.
 *   - Durable publish operation keyed by a stable operation id. A succeeded
 *     operation is returned, never repeated (graph replay is safe).
 *   - An uncertain write (timeout/5xx/crash after sending) is reconciled by
 *     searching Jira for the operation's unique label before any retry.
 *   - `idempotent: true` (workflow) returns an existing ticket instead of a 409.
 */
export async function publishDocument(
  documentId: string,
  integrationId: string,
  userId: string,
  opts: { idempotent?: boolean; workflowRunId?: string | null } = {},
): Promise<DbRow> {
  const db = getSupabaseClient();

  const doc = await getOwnedDocument(documentId, userId);
  const integration = await getOwnedIntegration(integrationId, userId);

  if (integration['is_active'] === false) {
    throw new BadRequestError(`Integration ${integrationId} is inactive`);
  }
  const intType = integration['type'] as string;
  if (!SUPPORTED_PUBLISH_TYPES.includes(intType)) {
    throw new BadRequestError(`Publishing to ${intType} is not supported yet`);
  }

  const { data: links, error: linkErr } = await db
    .from('ticket_links')
    .select('*')
    .eq('document_id', documentId);
  if (linkErr) throw new Error(`Failed to check existing ticket links: ${linkErr.message}`);
  const existingLinks = (links ?? []) as DbRow[];
  const sameIntegration = existingLinks.find((l) => l['integration_id'] === integrationId);
  if (sameIntegration) {
    if (opts.idempotent) {
      return { success: true, already_published: true, ticket_link: sameIntegration, external_id: sameIntegration['external_id'], external_url: sameIntegration['external_url'] };
    }
    throw new ConflictError(`Document ${documentId} has already been published to this integration`);
  }

  // Approval gate (same rule for every publishing entry point).
  const contentHash = await assertApprovedForPublish(doc, userId);

  const operationId = publishOperationId(documentId, integrationId, contentHash);
  const label = reconciliationLabel(operationId);
  const jira = await import('../integrations/jira/client');

  // Durable operation record. Missing table (migration not applied) → legacy guard only.
  let durable = true;
  const claim = await db
    .from('publish_operations')
    .insert({ operation_id: operationId, user_id: userId, document_id: documentId, integration_id: integrationId, content_hash: contentHash, status: 'pending', attempts: 1, workflow_run_id: opts.workflowRunId ?? null })
    .select()
    .maybeSingle();
  if (claim.error) {
    if (isMissingTableError(claim.error)) {
      durable = false;
      if (doc['status'] === 'published' && existingLinks.length === 0) {
        throw new ConflictError('Document is marked published but has no ticket link recorded. Check your tracker for an existing ticket before republishing.');
      }
    } else if (claim.error.code === '23505') {
      const op = await loadOperation(operationId);
      if (!op) throw new ConflictError('Publish operation is being created; retry shortly.');
      if (op['status'] === 'succeeded' && op['external_id']) {
        const base = { external_id: String(op['external_id']), external_url: String(op['external_url'] ?? ''), external_status: 'Open' };
        return { ...(await recordSuccess(documentId, integrationId, base)), already_published: true };
      }
      if (op['status'] === 'pending' && Date.now() - Date.parse(String(op['updated_at'] ?? op['created_at'])) < IN_FLIGHT_MS) {
        throw new ConflictError('This document is being published right now. Check again in a minute.');
      }
      if (op['status'] === 'pending' || op['status'] === 'uncertain') {
        // Reconcile before retrying: did the earlier attempt create the issue?
        const found = await jira.findIssueByLabel(integration, label);
        if (found) {
          await updateOperation(operationId, { status: 'succeeded', external_id: found.external_id, external_url: found.external_url, last_error: null });
          console.info(`🔁 Reconciled publish ${operationId}: found existing ${found.external_id}`);
          return { ...(await recordSuccess(documentId, integrationId, found)), reconciled: true };
        }
      }
      await updateOperation(operationId, { status: 'pending', attempts: Number(op['attempts'] ?? 0) + 1, last_error: null });
    } else {
      throw new Error(`Failed to record publish operation: ${claim.error.message}`);
    }
  }

  console.info(`🔄 Publishing document ${documentId} to integration ${integrationId} (op ${operationId.slice(0, 12)})...`);

  const universal = toUniversalFormat(doc);
  universal['labels'] = [...((universal['labels'] as string[]) ?? []), label];

  let result: PublishResult;
  try {
    result = await jira.publishToJira(universal, integration);
  } catch (err) {
    const definite = (err as { definite?: boolean }).definite === true;
    if (durable) await updateOperation(operationId, { status: definite ? 'failed' : 'uncertain', last_error: String(err instanceof Error ? err.message : err).slice(0, 500) });
    console.error(`❌ Failed to publish document ${documentId}:`, err);
    throw new UpstreamError(err instanceof Error ? err.message : String(err));
  }

  if (durable) await updateOperation(operationId, { status: 'succeeded', external_id: result.external_id, external_url: result.external_url, last_error: null });
  const out = await recordSuccess(documentId, integrationId, result);
  console.info(`✅ Published document ${documentId} as ticket ${result.external_id}`);
  return { ...out, operation_id: operationId };
}
