/**
 * Whose a session is, read from every stored fact that names who uploaded a part of it or edited a plan of it.
 *
 * Capture admits an event, prompt, transcript piece or attachment only from the machine its session is recorded under,
 * and a machine belongs to one person. So the session's machine and that machine's credentials answer for its events and
 * transcript pieces, however many there are, and the parts that keep an uploader of their own are read one by one. A
 * credential or a claim the server does not hold answers for nobody: a session is somebody's alone only where every fact
 * is there and names them.
 */
import type { SessionContents } from '@goondocks/myco-shared/session-deletion';
import type { RelationalStore } from '../../core/adapters.js';
import { assertion, read, refusalCode, rows, type Bound } from '../index.js';

const uploader = (token: string): string => `(SELECT c.member_id FROM member_credentials c WHERE c.id=${token})`;
const holder = (machine: string): string => `(SELECT mc.member_id FROM machine_claims mc WHERE mc.machine_id=${machine})`;
const of = (alias: string, project: string, session: string): string => `${alias}.project_id=${project} AND ${alias}.session_id=${session}`;
/** Somebody who worked on plan `p`, as `w`. */
const CONTRIBUTORS = 'plan_contributors w WHERE w.project_id=p.project_id AND w.plan_key=p.plan_key';

/** Every part of the session names `member` and nobody else. */
const onlyTheirsSql = (project: string, session: string, member: string): string => `(EXISTS (SELECT 1 FROM sessions s WHERE ${of('s', project, session)}
    AND ${holder('s.machine_id')}=${member} AND ${uploader('s.created_by_token_id')}=${member}
    AND NOT EXISTS (SELECT 1 FROM member_credentials c WHERE c.machine_id=s.machine_id AND c.member_id<>${member}))
  AND NOT EXISTS (SELECT 1 FROM transcripts t WHERE ${of('t', project, session)}
    AND (${holder('t.machine_id')} IS NOT ${member} OR ${uploader('t.token_id')} IS NOT ${member}))
  AND NOT EXISTS (SELECT 1 FROM attachments a WHERE ${of('a', project, session)} AND ${uploader('a.token_id')} IS NOT ${member})
  AND NOT EXISTS (SELECT 1 FROM session_artifacts r WHERE ${of('r', project, session)} AND r.author IS NOT ${member})
  AND NOT EXISTS (SELECT 1 FROM plans p WHERE ${of('p', project, session)}
    AND (NOT EXISTS (SELECT 1 FROM ${CONTRIBUTORS} AND w.member_id=${member}) OR EXISTS (SELECT 1 FROM ${CONTRIBUTORS} AND w.member_id<>${member}))))`;

/** Some part of the session names `member`. */
const partlyTheirsSql = (project: string, session: string, member: string): string => `(EXISTS (SELECT 1 FROM sessions s WHERE ${of('s', project, session)}
    AND (${holder('s.machine_id')}=${member} OR ${uploader('s.created_by_token_id')}=${member}))
  OR EXISTS (SELECT 1 FROM transcripts t WHERE ${of('t', project, session)} AND ${uploader('t.token_id')}=${member})
  OR EXISTS (SELECT 1 FROM attachments a WHERE ${of('a', project, session)} AND ${uploader('a.token_id')}=${member})
  OR EXISTS (SELECT 1 FROM plans p WHERE ${of('p', project, session)} AND EXISTS (SELECT 1 FROM ${CONTRIBUTORS} AND w.member_id=${member})))`;

/** The member may delete the session: it is theirs alone, or its deletion is the one they asked for. */
const deletableSql = (project: string, session: string, member: string): string => `CASE
  WHEN EXISTS (SELECT 1 FROM session_tombstones d WHERE ${of('d', project, session)})
    THEN EXISTS (SELECT 1 FROM session_tombstones d WHERE ${of('d', project, session)} AND d.created_by=${member})
  ELSE ${onlyTheirsSql(project, session, member)} END`;

const deletable = read<[project: string, session: string, member: string], { deletable: number }>({ name: 'sessionOwnership.deletable',
  sql: `SELECT ${deletableSql('?1', '?2', '?3')} AS deletable` });
/** What an authorization decision reads of the one session a request names. */
export const deletableBy = (projectId: string, sessionId: string, memberId: string): Bound<{ deletable: number }, 'read'> =>
  deletable.bind(projectId, sessionId, memberId);

export const NOT_ONLY_THEIRS = refusalCode('session_not_only_theirs');
/** Refuses the commit it stands in unless the session is the member's alone at that moment. */
export const onlyTheirs = assertion<[project: string, session: string, member: string]>({ name: 'sessionOwnership.onlyTheirs', refusal: NOT_ONLY_THEIRS,
  when: deletableSql('?1', '?2', '?3') });

/** How a session stands to one member: theirs alone, theirs in part, or not theirs, which a session the Project does not hold answers too. */
export type SessionStanding = 'only' | 'part' | 'none';
const standings = read<[project: string, sessions: string, member: string], { session_id: string; only: number; part: number }>({ name: 'sessionOwnership.standings',
  sql: `SELECT j.value AS session_id,${onlyTheirsSql('?1', 'j.value', '?3')} AS only,${partlyTheirsSql('?1', 'j.value', '?3')} AS part FROM json_each(?2) j
    WHERE NOT EXISTS (SELECT 1 FROM session_tombstones d WHERE ${of('d', '?1', 'j.value')})` });

// A harness reports a sub-agent by its transcript, by its start, or by both, so the larger count is the one that names each once.
const contents = read<[project: string, sessions: string], SessionContents>({ name: 'sessionOwnership.contents',
  sql: `SELECT COALESCE(SUM(MAX((SELECT COUNT(*) FROM transcripts t WHERE ${of('t', '?1', 'j.value')} AND t.role='subagent'),
        (SELECT COUNT(*) FROM events e WHERE ${of('e', '?1', 'j.value')} AND e.kind='subagent.start'))),0) AS subagents,
      COALESCE(SUM((SELECT COUNT(*) FROM plans p WHERE ${of('p', '?1', 'j.value')})),0) AS plans,
      COALESCE(SUM((SELECT a.n FROM session_attachment_counts a WHERE ${of('a', '?1', 'j.value')})),0) AS attachments,
      COALESCE(SUM((SELECT COUNT(*) FROM spores n WHERE ${of('n', '?1', 'j.value')})),0) AS spores
    FROM json_each(?2) j` });

/** Each named session's standing to the member. One deleted, or never held, stands to nobody and is absent. */
export async function sessionStandings(db: RelationalStore, projectId: string, sessionIds: readonly string[], memberId: string): Promise<Map<string, SessionStanding>> {
  const found = await rows(db, standings.bind(projectId, JSON.stringify(sessionIds), memberId));
  return new Map(found.map(row => [row.session_id, row.only === 1 ? 'only' : row.part === 1 ? 'part' : 'none'] as const));
}

/** What the sessions hold between them. */
export async function sessionContents(db: RelationalStore, projectId: string, sessionIds: readonly string[]): Promise<SessionContents> {
  const [sum] = await rows(db, contents.bind(projectId, JSON.stringify(sessionIds)));
  return sum!;
}
