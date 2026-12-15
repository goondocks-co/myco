import { dispatchOperation } from '../auth/operation-handler.js';
import { DISPATCH_REFUSAL_MESSAGE, type DispatchRefusal } from '../core/harness.js';
import { CURATION_TASK } from '../core/task-catalogue.js';
import { badRequest, ok } from './scope.js';

/**
 * A member's ask for one task to be run. The decision admits the Project and whether a fresh run may be spent; this
 * route decides only how the rest is asked for and answered, and `core/member-dispatch.ts` runs it.
 */
export const handleHarnessDispatch = dispatchOperation(body => {
  if (typeof body.task !== 'string' || !body.task.length || body.task.length > 128) return badRequest('dispatch requires task and projectId');
  // A switch that decides what a run spends is a boolean or absent; anything else is refused rather than read as off.
  for (const key of ['dryRun', 'fresh'] as const) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') return badRequest(`${key} must be true or false`);
  }
  return {
    task: body.task, dryRun: body.dryRun === true,
    timeoutSeconds: typeof body.timeoutSeconds === 'number' ? body.timeoutSeconds : undefined,
    group: typeof body.group === 'string' ? body.group : undefined,
    continuation: body.continuation,
  };
}, result => {
  switch (result.kind) {
    case 'unavailable': return dispatchRefusal('harness_unavailable', 409);
    case 'curation_admin': return Response.json({ error: result.dryRun ? 'curation_preview_needs_admin' : 'curation_hand_start_needs_admin',
      message: result.dryRun ? 'Only an administrator may preview curation.' : 'Members cannot start curation by hand; it runs automatically when an administrator enables it for the Project.' }, { status: 403 });
    case 'refused': return refuseAdmission(result.refusal, result.capability);
    case 'preview_only': return badRequest('curate-spores hand starts require an administrator and dryRun:true; normal groups are pulled by runners');
    case 'invalid_continuation': return Response.json({ error: 'invalid_curation_continuation', message: result.message }, { status: 400 });
    case 'no_preview': return ok({ outcome: result.outcome, continuation: result.continuation,
      message: result.outcome === 'vectors_pending' ? 'Every note checked is waiting for similarity data. No preview run was started.'
        : 'No qualifying curation group was found within the page budget; no preview run was started.' });
    case 'unchanged': return ok({ outcome: 'unchanged' });
    case 'started': return ok(result.answer);
    case 'tombstoned': return Response.json({ error: 'session_tombstoned', message: 'The session was deleted. No run was started.' }, { status: 409 });
    case 'daily_limit': {
      const { task, perDay, resetsAt, now } = result;
      if (task === CURATION_TASK) return Response.json({ error: 'daily_limit', task, perDay, resetsAt,
        message: `The preview allowance of ${perDay} runs for this administrator and Project in 24 hours is spent. Try again after an earlier preview leaves that window.` }, { status: 429 });
      return Response.json({ error: 'daily_limit', task, perDay, resetsAt }, {
        status: 429,
        ...(resetsAt === null ? {} : { headers: { 'retry-after': String(Math.max(1, Math.ceil((resetsAt - now) / 1000))) } }),
      });
    }
  }
});

/** Admission refusals retain their status and capability at preparation and commit. */
function refuseAdmission(refusal: DispatchRefusal, capability?: string): Response {
  return refusal === 'capability_off'
    ? Response.json({ error: refusal, capability, message: DISPATCH_REFUSAL_MESSAGE.capability_off }, { status: 409 })
    : dispatchRefusal(refusal);
}

/** Named dispatch refusals keep their code and words across admission and execution. */
function dispatchRefusal(error: DispatchRefusal, status = 400): Response {
  return Response.json({ error, message: DISPATCH_REFUSAL_MESSAGE[error] }, { status });
}
