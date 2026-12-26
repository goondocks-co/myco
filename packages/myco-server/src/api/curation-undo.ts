import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectCommand, projectRead } from '../auth/operation-handler.js';
import { sporeCurationUndo } from '../core/spore-curation-undo.js';
import { notFound, ok } from './scope.js';

export const handleSporeCurationUndo = projectRead(dashboardPolicies.projects, ({ params }) => params.sporeId,
  ({ db, key }) => async sporeId => ({ curation: await sporeCurationUndo(db, key, sporeId) }));

export const handleUndoCuration = projectCommand('undoCuration', ({ params }) => params.unitId, result => {
  if (result.ok) return ok(result);
  const { code, message, noteId, laterUnitId, laterNoteId } = result.refusal;
  return Response.json({ error: `curation_${code}`, message, noteId, laterUnitId, laterNoteId },
    { status: code === 'not_found' ? 404 : code === 'not_admin' ? 403 : 409 });
});
