/** What one session is to another, as every reader is told it: the related session where it may be named, or one marker that says nothing of it. */
import type { FamilyRelation, OutsideSession, RelatedSession } from '@goondocks/myco-shared/session-family';

/** A session's two relations as a row holds them: whether its start recorded one, and the related session's id where that resolved. */
export interface RelationColumns { started_by_recorded: number; started_by_session: string | null; continues_recorded: number; continues_session: string | null }

export const OUTSIDE_SESSION: OutsideSession = Object.freeze({ outside: true });

/** The one live session a start names that is in another Project its viewer may read, with its title. */
export interface SessionElsewhere { projectId: string; sessionId: string; title: string | null }
/** What was found elsewhere for one row, by relation; nothing where its own Project answered or nothing may be told. */
export type Elsewhere = Partial<Record<FamilyRelation, SessionElsewhere>>;

/**
 * The projection. `recorded` says whether the session's own start named a session by this relation; `resolved` is that
 * session's id when it is live in the same Project, as `relatedSessionColumns` reads it, and goes before one found
 * elsewhere. Null when nothing was recorded; the marker when neither answers.
 */
function relatedSession(recorded: unknown, resolved: unknown, projectId: string, elsewhere?: SessionElsewhere): RelatedSession | null {
  if (Number(recorded) !== 1 && recorded !== true) return null;
  if (typeof resolved === 'string' && resolved.length > 0) return { outside: false, projectId, sessionId: resolved };
  return elsewhere === undefined ? OUTSIDE_SESSION : { outside: false, projectId: elsewhere.projectId, sessionId: elsewhere.sessionId };
}

/** Both relations of a row of `projectId` read with `familyRelationColumns`. */
export function relationsOf(row: RelationColumns | Record<string, unknown>, projectId: string, elsewhere: Elsewhere = {}): { startedBy: RelatedSession | null; continues: RelatedSession | null } {
  const r = row as Record<string, unknown>;
  return { startedBy: relatedSession(r.started_by_recorded, r.started_by_session, projectId, elsewhere.started_by),
    continues: relatedSession(r.continues_recorded, r.continues_session, projectId, elsewhere.continues) };
}
