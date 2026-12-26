import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectCommand, projectRead } from '../auth/operation-handler.js';
import { sporeCurationUndo } from '../core/spore-curation-undo.js';
import { idParam, notFound, ok } from './scope.js';

export const handleSporeCurationUndo = projectRead(dashboardPolicies.projects, ({ params }) => idParam(params.sporeId) ?? notFound(),
  ({ db, key }) => async sporeId => ({ curation: await sporeCurationUndo(db, key, sporeId) }));

export const handleUndoCuration = projectCommand('undoCuration', ({ params }) => idParam(params.unitId) ?? notFound(), result => {
  if (result.ok) return ok(result);
  const { code, message, noteId, laterUnitId, laterNoteId } = result.refusal;
  return Response.json({ error: `curation_${code}`, message, noteId, laterUnitId, laterNoteId },
    { status: code === 'not_found' ? 404 : code === 'not_admin' ? 403 : 409 });
});
