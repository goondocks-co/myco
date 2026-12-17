import { administerServer } from '../auth/operation-handler.js';
import { type CleanupOmissionCursor } from '../db/storage/cleanup.js';
import { badRequest, ok, parseJsonObject } from './scope.js';

function omissionCursor(text: string): CleanupOmissionCursor | null {
  const value = text.length > 2048 ? null : parseJsonObject(text);
  if (value === null || Object.keys(value).length !== 3) return null;
  const { project_id, resource_kind, resource_id } = value;
  const named = (field: unknown): field is string => typeof field === 'string' && field.length > 0 && field.length <= 384;
  return named(project_id) && named(resource_kind) && named(resource_id) ? { project_id, resource_kind, resource_id } : null;
}

/** The operator sees sweep progress and candidates retained by the net-gain rule. */
export const handleStorageCleanup = administerServer('storageCleanup', ({ searchParams }) => {
  const asked = searchParams.get('retainedAfter');
  return asked === null ? undefined : omissionCursor(asked) ?? badRequest('retainedAfter must be a cleanup omission cursor');
}, ({ state, after, retained }) => ok({ state, retainedInline: retained.counts, retainedInlinePage: { after, next: retained.next, examined: retained.examined } }));

export const handleSetStorageCleanup = administerServer('setStorageCleanup', ({ fields: { paused, ...others } }) =>
  typeof paused === 'boolean' && Object.keys(others).length === 0 ? paused : badRequest('body must contain only a boolean paused'), state => ok({ state }));
