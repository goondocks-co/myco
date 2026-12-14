import type { OutsideSession, RelatedSession } from '@goondocks/myco-shared/session-family';
import type { RelationColumns } from '../db/sessions/family-relations.js';

export const OUTSIDE_SESSION: OutsideSession = Object.freeze({ outside: true });

/**
 * The projection. `recorded` says whether the session's own start named a session by this relation; `resolved` is that
 * session's id only when it is live in the same Project, as `relatedSessionColumns` reads it. Null when nothing was
 * recorded; the marker when it did not resolve.
 */
export function relatedSession(recorded: unknown, resolved: unknown): RelatedSession | null {
  if (Number(recorded) !== 1 && recorded !== true) return null;
  return typeof resolved === 'string' && resolved.length > 0 ? { outside: false, sessionId: resolved } : OUTSIDE_SESSION;
}

/** Both relations of a row read with `familyRelationColumns`. */
export function relationsOf(row: RelationColumns | Record<string, unknown>): { startedBy: RelatedSession | null; continues: RelatedSession | null } {
  const r = row as Record<string, unknown>;
  return { startedBy: relatedSession(r.started_by_recorded, r.started_by_session), continues: relatedSession(r.continues_recorded, r.continues_session) };
}
