/**
 * `POST /members/status`: the Deployment's health a member credential reads —
 * the target, the schema check, the bytes this credential stored (information,
 * never a limit), the transcript retention window, and the storage
 * measurements store maintenance last recorded, blob bytes among them — over
 * an empty body, resolving no Project, and to no credential but
 * a member's.
 */
import { describe, expect, it } from 'bun:test';
import { jsonBody } from '../helpers/json-body.js';
import worker from '@myco-server-worker/index.js';

import { issueMemberToken } from './helpers/member-token.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';

import { ensureMember } from '@myco-server-worker/auth/enrollment.js';

import { memberHeaders, sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV, asOwnerPost } from './helpers/owner.js';

const status = (token: string, body = '{}', extra: Record<string, string> = {}) =>
  new Request('https://s/members/status', { method: 'POST', headers: { ...memberHeaders(token, extra), 'content-type': 'application/json' }, body });

describe('POST /members/status', () => {

  it('refuses a body that is not the empty object, a run\'s credential and a grant, and creates no Project whatever the request names', async () => {
    const e = sqliteEnv();
    const env = { ...e.env, ...OWNER_ENV };
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const projects = e.sqlite.query('SELECT project_id FROM projects ORDER BY project_id').all();

    expect(await jsonBody(await worker.fetch(status(t.token, JSON.stringify({ project: 'proj_2' })), env))).toEqual({ persisted: false, code: 'unknown_field', reason: 'unknown field project' });
    expect(await jsonBody(await worker.fetch(status(t.token, 'not json'), env))).toEqual({ persisted: false, code: 'parse', reason: 'body must be JSON' });

    await ensureMember(e.db, HARNESS_MEMBER_ID, Date.now(), 'member', 'harness runtime');
    const harness = await issueMemberToken(e.db, { memberId: HARNESS_MEMBER_ID, machineId: 'harness' }, Date.now());
    expect(await jsonBody(await worker.fetch(status(harness.token), env))).toEqual({ error: 'unauthorized' });

    const minted = await worker.fetch(await asOwnerPost(e.db, '/api/projects/proj_1/grants', { label: 'status reader' }), env);
    const { key } = await minted.json() as { key: string };
    const asGrant = await worker.fetch(new Request('https://s/members/status', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'cf-connecting-ip': '1.2.3.4', 'content-type': 'application/json' }, body: '{}' }), env);
    expect(asGrant.status).toBe(401);

    const unseen = await worker.fetch(status(t.token, '{}', { 'x-myco-project': 'proj_never_seen' }), env);
    expect(((await unseen.json()) as { persisted: boolean }).persisted).toBe(true);
    expect(e.sqlite.query('SELECT project_id FROM projects ORDER BY project_id').all()).toEqual(projects);
  });
});
