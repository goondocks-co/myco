/**
 * A person retires a current spore, or restores one retired with nothing in its place, from the dashboard.
 *
 * Each goes through the spore writer the tools use (`writeSpore`): a retirement is its `obsolete` write, a restore its `restore` transition, which
 * no tool offers. Each is recorded as the signed-in member's and bound to the revision the page read: a page showing a spore that has changed
 * since is refused with a conflict and nothing is changed. Each answers the spore as it stands afterwards, as `GET /api/projects/{p}/spores/{id}` does.
 */
import { projectCommand } from '../auth/operation-handler.js';
import type { CommandResult } from '../core/project-commands.js';
import { SPORE_ERASED } from '../core/spore-admission.js';
import { badRequest, idParam, notFound, ok } from './scope.js';

/** The page's spore moved since it was read: reload it and decide again. */
const SPORE_CHANGED = 'spore_changed';
/** The spore was replaced or merged, so it reads its replacement and has nothing to restore. */
const SPORE_REPLACED = 'spore_replaced';
const REPLACED_STATUSES: ReadonlySet<string> = new Set(['superseded', 'consolidated']);

const CHANGED_MESSAGE = 'This spore changed after the page showed it, and nothing was changed. Reload the page and try again.';
const REPLACED_MESSAGE = 'This spore was replaced, so it cannot be restored, and nothing was changed. Read what replaced it instead.';
const ERASED_MESSAGE = 'This spore was erased, so it cannot be retired or restored, and nothing was changed.';
const REVISION_REQUIRED = 'revision is required: send the revision of the spore the page showed.';
const REASON_REQUIRED = 'A reason is required to retire a spore, and nothing was changed. Say why it no longer holds.';

/** The revision the page read, or the answer that refuses the request. */
const pageRevision = (revision: unknown): number | Response =>
  typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0 ? revision : badRequest(REVISION_REQUIRED);

/**
 * The write's outcome as the dashboard reads it: the spore as it stands, or the refusal a person can act on. A restore of a replaced spore is
 * refused as replaced; every other stale spore, a retirement's included, changed after the page read it.
 */
const answer = (change: 'retire' | 'restore') => (result: CommandResult<'retireSpore' | 'restoreSpore'>): Response => {
  switch (result.kind) {
    case 'changed': return result.article === null ? notFound() : ok(result.article);
    case 'absent': return notFound();
    case 'erased': return Response.json({ error: SPORE_ERASED, message: ERASED_MESSAGE }, { status: 409 });
    case 'invalid': return badRequest(result.reason);
    case 'stale': {
      const { status, revision } = result;
      const replaced = change === 'restore' && typeof status === 'string' && REPLACED_STATUSES.has(status);
      return Response.json({ error: replaced ? SPORE_REPLACED : SPORE_CHANGED, message: replaced ? REPLACED_MESSAGE : CHANGED_MESSAGE,
        status, revision }, { status: 409 });
    }
  }
};

/** `POST …/spores/{sporeId}/retire` with `{ reason, revision }`: retire a current spore with the reason the person gave. */
export const handleRetireSpore = projectCommand('retireSpore', ({ params, fields }) => {
  const revision = pageRevision(fields.revision);
  if (revision instanceof Response) return revision;
  const reason = typeof fields.reason === 'string' ? fields.reason.trim() : '';
  if (reason === '') return badRequest(REASON_REQUIRED);
  const sporeId = idParam(params.sporeId);
  return sporeId === null ? notFound() : { sporeId, reason, revision };
}, answer('retire'));

/** `POST …/spores/{sporeId}/restore` with `{ revision }`: return a spore retired with nothing in its place to the current spores. */
export const handleRestoreSpore = projectCommand('restoreSpore', ({ params, fields }) => {
  const revision = pageRevision(fields.revision);
  if (revision instanceof Response) return revision;
  const sporeId = idParam(params.sporeId);
  return sporeId === null ? notFound() : { sporeId, revision };
}, answer('restore'));
