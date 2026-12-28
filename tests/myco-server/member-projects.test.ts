/**
 * `POST /members/projects/list` and `POST /members/projects`: a member's own view of the Deployment's projects, and
 * the project it creates to connect a folder to (#1499). Any live member reaches both over its CLI credential.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';

import { OWN_SESSION_COUNT_MAX, OWN_SESSION_COUNT_PATH } from '@goondocks/myco-shared/member-protocol';
import { envelope, memberPost, sqliteEnv } from './helpers/fixtures.js';

describe('a member\'s projects', () => {

  it('counts the sessions the asking member uploaded to one project and still has there, and answers nothing else', async () => {
    const e = sqliteEnv();
    const now = Date.now();
    const mine = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
    const replaced = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
    const theirs = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, now);
    const start = async (token: string, sessionId: string, project: string) => expect(await (await worker.fetch(memberPost(token, envelope({ sessionId, eventId: crypto.randomUUID(), kind: 'prompt', payload: { promptId: crypto.randomUUID(), text: 'hello', origin: 'user' } }), '/events', { 'x-myco-project': project }), e.env)).json()).toMatchObject({ persisted: true });
    for (const [token, session, project] of [[mine.token, 'a', 'proj_1'], [mine.token, 'b', 'proj_1'], [replaced.token, 'c', 'proj_1'], [theirs.token, 'd', 'proj_1'], [mine.token, 'e', 'proj_2']] as const) await start(token, session, project);
    e.sqlite.run('UPDATE member_credentials SET revoked_at = ? WHERE id = ?', [now, replaced.tokenId]);
    const count = async (token: string, project: string, body: unknown = {}) => (await worker.fetch(memberPost(token, body, OWN_SESSION_COUNT_PATH, { 'x-myco-project': project }), e.env)).json();
    expect([await count(mine.token, 'proj_1'), await count(mine.token, 'proj_2'), await count(theirs.token, 'proj_1')])
      .toEqual([3, 1, 1].map(held => ({ persisted: true, count: held })));
    e.sqlite.run(`INSERT INTO session_tombstones (project_id, session_id, created_at, created_by) VALUES ('proj_1', 'a', ?, 'mem_m')`, [now]);
    expect(await count(mine.token, 'proj_1')).toEqual({ persisted: true, count: 2 });
    // An archived project still holds what was sent to it; one the server does not have is refused, not counted.
    e.sqlite.run(`UPDATE projects SET archived_at = 1 WHERE project_id = 'proj_1'`);
    expect([await count(mine.token, 'proj_1'), await count(mine.token, 'proj_none'), await count(mine.token, 'proj_1', { member: 'mem_machine_2' })])
      .toEqual([{ persisted: true, count: 2 }, { persisted: false, code: 'no_project', reason: 'Project not found' }, { persisted: false, code: 'unknown_field', reason: 'unknown field member' }]);
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, holds_content)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i <= ${OWN_SESSION_COUNT_MAX}) SELECT 'proj_2', 'many-' || i, 'machine_1', ?, 1, 1, 1 FROM n`, [mine.tokenId]);
    expect(await count(mine.token, 'proj_2')).toEqual({ persisted: true, count: OWN_SESSION_COUNT_MAX });
    // A session whose credential is gone is somebody's: never left out of a number, and no hindrance to who it is known not to be.
    e.sqlite.run('DELETE FROM member_credentials WHERE id = ?', [replaced.tokenId]);
    expect([await count(mine.token, 'proj_1'), await count(theirs.token, 'proj_1')]).toEqual([null, 1].map(held => ({ persisted: true, count: held })));
    e.sqlite.run('DELETE FROM raw_credentials WHERE token_id = ?', [replaced.tokenId]);
    expect(await count(theirs.token, 'proj_1')).toEqual({ persisted: true, count: null });
  });
});
