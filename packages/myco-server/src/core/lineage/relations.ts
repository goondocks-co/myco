/** What one session is to another, as every reader is told it: the related session where it may be named, or one marker that says nothing of it. */
import type { OutsideSession, RelatedSession } from '@goondocks/myco-shared/session-family';

/** A session's two relations as a row holds them: whether its start recorded one, and the related session's id where that resolved. */
export interface RelationColumns { started_by_recorded: number; started_by_session: string | null; continues_recorded: number; continues_session: string | null }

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
