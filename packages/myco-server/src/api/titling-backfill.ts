/**
 * The imported-session backfill, for the operator: where it stands, and the
 * switch that starts and stops it.
 *
 * The switch is the `enabled` field of the `title-summary` schedule block in
 * the owner's `agent.tasks` override, written through the one settings writer;
 * the block's other fields stay as the override holds them.
 */
import { administerServer } from '../auth/operation-handler.js';
import { leafRevision } from './settings.js';
import { badRequest, ok } from './scope.js';

/** `GET /api/titling-backfill`: the policy, what is left to title, and how the trailing day's runs went. */
export const handleTitlingBackfill = administerServer('titlingBackfill', () => undefined);

/** `PUT /api/titling-backfill` with `{ enabled }`: sets the backfill block's switch in the owner's task overrides and answers the progress as it then stands. An absent task entry or schedule is created; one that is present and not an object, `null` included, is refused rather than replaced. */
export const handleSetTitlingBackfill = administerServer('setTitlingBackfill', ({ ifMatch, fields: { enabled } }) => {
  const revision = leafRevision('agent.tasks', ifMatch);
  if (revision instanceof Response) return revision;
  return typeof enabled === 'boolean' ? { enabled, revision } : badRequest('enabled must be true or false');
}, (result) => {
  if (result.applied) return ok(result.progress);
  const { refusal } = result;
  if (refusal.reason === 'conflict') return Response.json({ applied: false, ...refusal }, { status: 409 });
  return badRequest(`the task overrides could not be written: ${refusal.reason === 'invalid_value' ? refusal.detail : refusal.reason}; correct them under Settings → Advanced → Model sizes → Overrides for each task first`);
});
