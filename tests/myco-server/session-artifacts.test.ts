import { SERVER_VALUE, MASKED_SERVER_VALUE } from '../helpers/secret-corpus.js';
/**
 * What a session reports it created, through `myco_outcomes` and the session page's read.
 *
 * Every session here is started by the capture route and every report lands through the tool or its one writer. A
 * report is admitted only against the caller's own live session, is minted once, and is never rewritten; the page
 * read serves the same rows a page at a time and links only the hosts it names.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { issueMemberToken } from './helpers/member-token.js';
import { tombstoneSession } from './helpers/session-deletion.js';
import { ARTIFACT_ID_REASON, ARTIFACT_URL_REASON, reportSessionArtifact } from '@myco-server-worker/core/session-artifacts.js';
import { envelope, memberHeaders, memberPost, sqliteEnv, uuid } from './helpers/fixtures.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';

const P = 'proj_1';
const PR = 'https://github.com/goondocks-co/myco/pull/1931';
const REFUSED = { ok: false, error: 'session_id not found' };

const rpc = (name: string, args: Record<string, unknown>) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

async function rig() {
  const e = sqliteEnv();
  const now = Date.now();
  const t1 = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
  const t2 = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, now);
  let event = 100;
  /** A session as the capture route starts it, under the token's machine. */
  const start = async (token: string, sessionId: string, projectId = P) => {
    const res = await worker.fetch(memberPost(token, envelope({
      eventId: uuid(event++), sessionId, kind: 'session.start', createdAt: 1_000, payload: { agent: 'claude-code', startedAt: 1_000 },
    }), '/events', { [PROJECT_HEADER]: projectId }), e.env);
    expect({ sessionId, persisted: ((await res.json()) as { persisted?: boolean }).persisted }).toEqual({ sessionId, persisted: true });
  };
  const call = async (token: string, args: Record<string, unknown>) => {
    const res = await worker.fetch(new Request('https://s/mcp', { method: 'POST', headers: memberHeaders(token), body: rpc('myco_outcomes', { project: P, ...args }) }), e.env);
    const body = await res.json() as { result?: { structuredContent?: { result?: any } }; error?: any };
    return body.result?.structuredContent?.result ?? { rpcError: body.error };
  };
  const report = (token: string, over: Record<string, unknown> = {}) =>
    call(token, { op: 'report', session_id: 's_mine', kind: 'pr', artifact_id: '1931', url: PR, ...over });
  const page = async (sessionId: string, query = '') => {
    const res = await worker.fetch(await asOwner(e.db, `/api/projects/${P}/sessions/${sessionId}/artifacts${query}`), { ...e.env, ...OWNER_ENV });
    return { status: res.status, body: await res.json() as any };
  };
  const rows = () => e.sqlite.query('SELECT session_id, kind, artifact_id, url FROM session_artifacts ORDER BY reported_at, id').all();
  return { ...e, now, t1, t2, start, call, report, page, rows };
}

describe('myco_outcomes report', () => {
  it('stores only masked artifact names and URL parameters', async () => {
    const r = await rig();
    r.env.SESSION_SECRET = SERVER_VALUE;
    await r.start(r.t1.token, 's_mine');
    await r.report(r.t1.token, { artifact_id: SERVER_VALUE, url: PR + '?label=' + SERVER_VALUE });
    expect(r.rows()).toMatchObject([{ artifact_id: MASKED_SERVER_VALUE, url: PR + '?label=' + MASKED_SERVER_VALUE }]);
  });

  it('offers a reported address as a link only on github.com itself', async () => {
    const r = await rig();
    await r.start(r.t1.token, 's_mine');
    for (const [artifact_id, url] of [['1', PR], ['2', 'https://github.com:444/o/r/pull/2'], ['3', 'https://github.com.example.com/o/r/pull/3']]) await r.report(r.t1.token, { artifact_id, url });
    const { body } = await r.page('s_mine');
    expect(Object.fromEntries(body.rows.map((row: { artifactId: string; linked: boolean }) => [row.artifactId, row.linked]))).toEqual({ 1: true, 2: false, 3: false });
  });

  it('refuses a session the caller may not name — another machine\'s, another Project\'s, a deleted one or an unknown one — and stores nothing', async () => {
    const r = await rig();
    await r.start(r.t1.token, 's_mine');
    await r.start(r.t2.token, 's_theirs');
    await r.start(r.t1.token, 's_elsewhere', 'proj_2');
    await r.start(r.t1.token, 's_deleted');
    await tombstoneSession({ db: r.db }, { projectId: P }, 's_deleted', 'test', r.now);
    for (const session_id of ['s_theirs', 's_elsewhere', 's_deleted', 's_never']) {
      expect({ session_id, answer: await r.report(r.t1.token, { session_id }) }).toEqual({ session_id, answer: REFUSED });
    }
    expect(await r.report(r.t1.token, { session_id: undefined })).toEqual({ ok: false, error: 'session_id is required for op: report' });
    expect(await r.call(r.t1.token, { op: 'list', session_id: 's_elsewhere' })).toEqual(REFUSED);
    expect(r.rows()).toEqual([]);
  });

  it('refuses a url that is not https, carries credentials or is malformed, and an artifact id that is blank or too long, storing nothing', async () => {
    const r = await rig();
    await r.start(r.t1.token, 's_mine');
    for (const url of ['http://github.com/o/r/pull/1', 'javascript:alert(1)', 'https://user:secret@github.com/o/r/pull/1', 'not a url', `https://example.com/${'a'.repeat(2048)}`]) {
      expect({ url: url.slice(0, 40), answer: await r.report(r.t1.token, { url }) }).toEqual({ url: url.slice(0, 40), answer: { ok: false, error: ARTIFACT_URL_REASON } });
    }
    for (const artifact_id of ['  ', 'a'.repeat(257), 'v1\n2']) {
      expect({ artifact_id: artifact_id.slice(0, 10), answer: await r.report(r.t1.token, { artifact_id }) }).toEqual({ artifact_id: artifact_id.slice(0, 10), answer: { ok: false, error: ARTIFACT_ID_REASON } });
    }
    expect((await r.report(r.t1.token, { kind: 'commit' })).code).toBe('invalid_input');
    expect(r.rows()).toEqual([]);
  });

  it('writes nothing for a session deleted after admission, and goes with its session when that is deleted', async () => {
    const r = await rig();
    await r.start(r.t1.token, 's_mine');
    await r.start(r.t1.token, 's_gone');
    await tombstoneSession({ db: r.db }, { projectId: P }, 's_gone', 'test', r.now);
    expect(await reportSessionArtifact(r.db, { projectId: P }, { sessionId: 's_gone', kind: 'tag', artifactId: 'v1', url: 'https://github.com/o/r/releases/tag/v1', author: 'mem_machine_1', reportedAt: 1 }))
      .toEqual({ outcome: 'no_session' });
    expect((await r.report(r.t1.token)).created).toBe(true);
    await tombstoneSession({ db: r.db }, { projectId: P }, 's_mine', 'test', r.now);
    expect(r.rows()).toEqual([]);
    expect((await r.page('s_mine')).status).toBe(404);
  });
});
