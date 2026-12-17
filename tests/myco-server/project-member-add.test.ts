import { describe, expect, it } from 'bun:test';
import { PROJECT_MEMBER_REFUSALS, type ProjectMemberRefusal } from '@goondocks/myco-shared/vocabulary';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { withDocumentStores } from './helpers/document-stores.js';
import { memberHeaders, memoryBlobStore, noOutboundFetch, recordingLimiter } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { changingAtStatement } from './helpers/store-faults.js';

const PEOPLE = { mem_owner: 'admin', mem_ada: 'admin', mem_bea: 'admin', mem_lin: 'member', mem_pat: 'member', mem_gone: 'member' } as const;
type Person = keyof typeof PEOPLE;
const account = (person: string) => String(700_000 + Object.keys(PEOPLE).indexOf(person));
interface Ask { body?: string; store?: RelationalStore; rotates?: boolean; bound?: string }

/** An owner, two more admins, two members and one removed, at a Deployment holding the projects `project` and `other`. */
async function deployment(db: RelationalStore) {
  let now = Date.now();
  const sql = (text: string, ...values: unknown[]) => db.prepare(text).bind(...values).run();
  for (const [id, role] of Object.entries(PEOPLE)) {
    await ensureMember(db, id, now, role);
    await sql('UPDATE members SET github_id=? WHERE id=?', account(id), id);
  }
  await ensureMember(db, HARNESS_MEMBER_ID, now, 'member');
  await sql("UPDATE deployment_ownership SET member_id='mem_owner',revision=revision+1 WHERE id=1");
  await sql("UPDATE members SET revoked_at=?,revoked_by='mem_owner' WHERE id='mem_gone'", now);
  const server = createServer({ now: () => ++now, sourceOf: () => '127.0.0.1', fetchImpl: noOutboundFetch });
  const send = async (request: Request, store = db): Promise<Record<string, unknown>> => {
    const response = await server.handleRequest(request, serverEnvFromBindings({ ...OWNER_ENV, MYCO_DB: store, SOURCE_LIMIT: recordingLimiter(), TOKEN_LIMIT: recordingLimiter(), BUCKET: memoryBlobStore() }));
    return { status: response.status, ...await response.json() as Record<string, unknown> };
  };
  const pair = (person: string, project: string) => `projects/${project}/members/${person}`;
  const dashboard = async (as: Person, person: string, project = 'project', { body = '{}', store }: Ask = {}) => send(new Request(`https://s/api/${pair(person, project)}`,
    { method: 'PUT', body, headers: { cookie: await ownerCookie(db, now, account(as)), origin: 'https://s', 'content-type': 'application/json' } }), store);
  const wire = async (as: string, person: string, project = 'project', { body = '{}', store, rotates, bound }: Ask = {}) => {
    const { token, tokenId } = await issueMemberToken(db, { memberId: as, machineId: `m_${as}` }, now, null, undefined, { rotates });
    if (bound) await sql("UPDATE member_credentials SET purpose='sandbox',source_enrollment_id=id,bound_project_id=? WHERE id=?", bound, tokenId);
    return send(new Request(`https://s/members/${pair(person, project)}`, { method: 'PUT', body, headers: memberHeaders(token) }), store);
  };
  const history = async (person: string) => (await db.prepare('SELECT project_id AS project,kind,via,actor_id AS actor FROM project_membership_history WHERE member_id=? ORDER BY revision').bind(person).all()).results;
  return { db, sql, dashboard, wire, history };
}

const receipt = (project: string, actor: string) => ({ project, kind: 'start', via: 'add', actor });
const reasoned = (error: ProjectMemberRefusal, status = 409) => ({ status, error, reason: PROJECT_MEMBER_REFUSALS[error] });
const unsaved = (code: ProjectMemberRefusal) => ({ status: 200, persisted: false, code, reason: PROJECT_MEMBER_REFUSALS[code] });
const notAdmin = { status: 403, error: 'not_admin' };

describe('adding a person to a project', () => {
  it('gives one membership for both addresses, and refuses each caller and target by name', () => withDocumentStores(async db => {
    const { sql, dashboard, wire, history } = await deployment(db);
    const first = await dashboard('mem_ada', 'mem_lin');
    expect(first).toEqual({ status: 200, membership: { memberId: 'mem_lin', projectId: 'project', revision: 1, startRevision: 1, via: 'add', addedBy: 'mem_ada', addedAt: expect.any(Number) } });
    expect(await wire('mem_owner', 'mem_lin')).toEqual({ ...first, persisted: true });
    expect(await history('mem_lin')).toEqual([receipt('project', 'mem_ada')]);
    expect(await wire('mem_ada', 'mem_owner')).toMatchObject({ persisted: true, membership: { memberId: 'mem_owner', addedBy: 'mem_ada' } });
    expect(await dashboard('mem_ada', 'mem_ada')).toMatchObject({ status: 200, membership: { memberId: 'mem_ada' } });

    for (const [person, code] of [['mem_gone', 'member_revoked'], [HARNESS_MEMBER_ID, 'member_is_runtime']] as const) {
      expect(await dashboard('mem_ada', person)).toEqual(reasoned(code));
      expect(await wire('mem_ada', person)).toEqual(unsaved(code));
    }
    for (const [person, project, code, reason] of [['mem_nobody', 'project', 'not_found', PROJECT_MEMBER_REFUSALS.not_found], ['mem_pat', 'absent', 'no_project', 'Project not found']] as const) {
      expect(await dashboard('mem_ada', person, project)).toEqual({ status: 404, error: 'not_found' });
      expect(await wire('mem_ada', person, project)).toEqual({ status: 200, persisted: false, code, reason });
    }
    for (const body of ['{"role":"admin"}', '[]', 'x']) {
      expect(await dashboard('mem_ada', 'mem_pat', 'project', { body })).toEqual(reasoned('bad_request', 400));
      expect(await wire('mem_ada', 'mem_pat', 'project', { body })).toEqual(unsaved('bad_request'));
    }

    // Whoever may not add learns nothing about the project or the person, nor of a membership already there.
    const everywhere = [['mem_pat', 'project'], ['mem_lin', 'project'], ['mem_nobody', 'project'], ['mem_gone', 'project'], ['mem_pat', 'absent']] as const;
    const asMember = await dashboard('mem_lin', 'mem_pat');
    expect(asMember).toMatchObject(notAdmin);
    const overWire = await wire('mem_lin', 'mem_pat');
    expect(overWire).toMatchObject({ persisted: false, code: 'not_admin' });
    for (const [person, project] of everywhere) {
      expect(await dashboard('mem_lin', person, project)).toEqual(asMember);
      expect(await wire('mem_lin', person, project)).toEqual(overWire);
      expect(await wire('mem_ada', person, project, { bound: 'project' })).toEqual(overWire);
    }
    expect(await wire('mem_ada', 'mem_pat', 'project', { rotates: false })).toMatchObject({ persisted: false, code: 'non_rotating' });
    expect(await history('mem_pat')).toEqual([]);

    await sql("UPDATE members SET role='member',role_revision=role_revision+1 WHERE id='mem_ada'");
    expect(await dashboard('mem_ada', 'mem_lin')).toEqual(asMember);
    expect(await wire('mem_ada', 'mem_lin')).toEqual(overWire);
    await sql("UPDATE projects SET archived_at=1 WHERE project_id='project'");
    for (const person of ['mem_lin', 'mem_pat']) {
      expect(await dashboard('mem_bea', person)).toEqual(reasoned('project_archived'));
      expect(await wire('mem_bea', person)).toEqual(unsaved('project_archived'));
    }
    expect([await history('mem_lin'), await history('mem_pat'), await history('mem_gone')]).toEqual([[receipt('project', 'mem_ada')], [], []]);
  }), 120_000);

  it('writes nothing when what it was decided on changes before the write', () => withDocumentStores(async db => {
    const { sql, dashboard, wire, history } = await deployment(db);
    const racing = (change: () => unknown) => ({ store: changingAtStatement(db, 'membership.admitted', change).store });
    const role = (id: string, held: string) => sql('UPDATE members SET role=?,role_revision=role_revision+1 WHERE id=?', held, id);
    const archive = (at: number | null) => sql("UPDATE projects SET archived_at=? WHERE project_id='project'", at);
    const revoke = (id: string, at: number | null) => sql("UPDATE members SET revoked_at=?,revoked_by='mem_owner' WHERE id=?", at, id);
    const retry = { status: 503, persisted: false, code: 'unavailable' };
    for (const [change, undo, onDashboard, onWire] of [
      [() => role('mem_ada', 'member'), () => role('mem_ada', 'admin'), notAdmin, retry],
      [() => revoke('mem_ada', 1), () => revoke('mem_ada', null), notAdmin, retry],
      [() => archive(1), () => archive(null), reasoned('project_archived'), unsaved('project_archived')],
      [() => revoke('mem_pat', 1), () => revoke('mem_pat', null), reasoned('member_changed'), unsaved('member_changed')],
      [() => role('mem_pat', 'admin'), () => role('mem_pat', 'member'), reasoned('member_changed'), unsaved('member_changed')],
    ] as const) {
      expect(await dashboard('mem_ada', 'mem_pat', 'project', racing(change))).toMatchObject(onDashboard);
      await undo();
      expect(await wire('mem_ada', 'mem_pat', 'project', racing(change))).toMatchObject(onWire);
      await undo();
    }
    expect(await wire('mem_ada', 'mem_pat', 'project', racing(() => sql("UPDATE member_credentials SET revoked_at=1 WHERE member_id='mem_ada'")))).toMatchObject(retry);
    expect(await history('mem_pat')).toEqual([]);

    expect(await dashboard('mem_ada', 'mem_pat', 'project', racing(() => dashboard('mem_bea', 'mem_pat', 'other')))).toEqual(reasoned('revision_conflict'));
    expect(await history('mem_pat')).toEqual([receipt('other', 'mem_bea')]);
    expect(await dashboard('mem_ada', 'mem_pat', 'project', racing(() => wire('mem_bea', 'mem_pat')))).toMatchObject({ status: 200, membership: { addedBy: 'mem_bea', revision: 2 } });
    expect(await history('mem_pat')).toEqual([receipt('other', 'mem_bea'), receipt('project', 'mem_bea')]);
    expect(await wire('mem_ada', 'mem_lin', 'project', racing(() => dashboard('mem_bea', 'mem_lin', 'other')))).toEqual(unsaved('revision_conflict'));
    expect(await history('mem_lin')).toEqual([receipt('other', 'mem_bea')]);

    expect(await dashboard('mem_ada', 'mem_ada', 'project', racing(() => dashboard('mem_bea', 'mem_ada')))).toEqual({ status: 404, error: 'not_found' });
    expect(await history('mem_ada')).toEqual([receipt('project', 'mem_bea')]);
  }), 120_000);
});
