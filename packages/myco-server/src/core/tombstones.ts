/**
 * Session deletion retains its identity and tombstone, clears its title and summary, and removes captured projections, the
 * context served to it and the record of which runs read or were served it. A spore kept from it names no prompt of it.
 * Saved knowledge, the runs themselves and other sessions remain. Reads exclude tombstones; ingestion refuses subsequent
 * capture and import for the same session ID.
 *
 * Deletion is one accepted job: acceptance commits the tombstone at once, and a durable job removes the rest in bounded
 * pages, each page recording its blob release candidates in the commit that removes its rows.
 */
import type { OwnDeletionPreview, OwnDeletions, SessionDeletionOffer } from '@goondocks/myco-shared/session-deletion';
import type { RelationalStore, ServerEnv } from './adapters.js';
import { acceptOwnSessionDeletion, acceptSessionDeletion, type DeletionAccept, type DeletionProgress } from '../db/sessions/deletion.js';
import type { ProjectKey } from '../read/scope.js';
import { sessionContents, sessionStandings } from '../db/sessions/ownership.js';
import { emit } from '../telemetry.js';

function announced(projectId: string, sessionId: string, { phase, state }: DeletionProgress): void {
  emit({ kind: 'session_tombstoned', projectId, sessionId, phase, state });
}

/** Accepts a session's deletion and hands back its job's progress; null when the Project holds no such session. Accepting it again changes nothing. */
export async function tombstoneSession(
  env: Pick<ServerEnv, 'db'>, scope: ProjectKey, sessionId: string, by: string, nowMs: number, reason?: string,
): Promise<DeletionProgress | null> {
  const progress = await acceptSessionDeletion(env.db, { projectId: scope.projectId, sessionId, by, ...(reason === undefined ? {} : { reason }), now: nowMs });
  if (progress !== null) announced(scope.projectId, sessionId, progress);
  return progress;
}

/** The same for a session only its member may delete: `not_only_theirs` where somebody else has, or may have, a part in it. */
export async function tombstoneOwnSession(env: Pick<ServerEnv, 'db'>, accept: DeletionAccept): Promise<DeletionProgress | 'not_only_theirs' | null> {
  const progress = await acceptOwnSessionDeletion(env.db, accept);
  if (progress !== null && progress !== 'not_only_theirs') announced(accept.projectId, accept.sessionId, progress);
  return progress;
}

/** Deletes each session that is the member's alone, one commit apiece, so what one refuses costs the others nothing. */
export async function deleteOwnSessions(env: Pick<ServerEnv, 'db'>, scope: ProjectKey, sessionIds: readonly string[], by: string, now: number): Promise<OwnDeletions> {
  const { projectId } = scope;
  const refused: string[] = [];
  let deleted = 0;
  for (const sessionId of new Set(sessionIds)) {
    const progress = await tombstoneOwnSession(env, { projectId, sessionId, by, now });
    if (progress === null || progress === 'not_only_theirs') refused.push(sessionId);
    else deleted += 1;
  }
  const shared = refused.length === 0 ? 0 : [...(await sessionStandings(env.db, projectId, refused, by)).values()].filter(standing => standing !== 'none').length;
  return { deleted, shared, absent: refused.length - shared };
}

/** What deleting the member's own sessions would take and leave, and how many of those named it would refuse. */
export async function ownDeletionPreview(db: RelationalStore, scope: ProjectKey, sessionIds: readonly string[], memberId: string): Promise<OwnDeletionPreview> {
  const { projectId } = scope;
  const wanted = [...new Set(sessionIds)];
  const standings = await sessionStandings(db, projectId, wanted, memberId);
  const own = wanted.filter(id => standings.get(id) === 'only');
  const shared = wanted.filter(id => standings.get(id) === 'part').length;
  return { own: own.length, shared, absent: wanted.length - own.length - shared, contents: await sessionContents(db, projectId, own) };
}

/** Whether a session's page offers its reader to delete it. */
export async function sessionDeletionOffer(db: RelationalStore, scope: ProjectKey, sessionId: string, memberId: string,
  mayDelete: (ownerMemberId?: string) => boolean): Promise<SessionDeletionOffer> {
  const standing = (await sessionStandings(db, scope.projectId, [sessionId], memberId)).get(sessionId);
  if (mayDelete(standing === 'only' ? memberId : undefined)) return { by: 'you', contents: await sessionContents(db, scope.projectId, [sessionId]) };
  return standing === 'part' ? { by: 'administrator' } : null;
}
