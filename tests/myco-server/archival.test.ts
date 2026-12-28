import { runRouteFixture } from './helpers/run-routes.js';
/**
 * Project archival.
 *
 * An archived project refuses capture on the two capture routes with a named,
 * terminal refusal in each route's shape. Credentials still rotate; archived
 * Projects refuse new intelligence claims. Listings hide it by
 * default and show it on request; everything captured stays readable; unarchive
 * restores capture.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { MEMBER_TOKEN_REFRESH_WINDOW_MS, MEMBER_TOKEN_TTL_MS } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from './helpers/member-token.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { blobPost, envelope, memberPost, sqliteEnv, uuid } from './helpers/fixtures.js';
import { asOwner, asOwnerPost, OWNER_ENV } from './helpers/owner.js';

const json = async (res: Response) => res.json() as Promise<Record<string, unknown>>;

async function rig() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV };
  const now = Date.now();
  const token = (await issueMemberToken(fixture.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now)).token;
  const windowed = (await issueMemberToken(fixture.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now - (MEMBER_TOKEN_TTL_MS - MEMBER_TOKEN_REFRESH_WINDOW_MS / 2))).token;
  const fetch = (req: Request) => worker.fetch(req, env);
  const owner = async (path: string) => json(await fetch(await asOwner(fixture.db, path)));
  const ownerPost = async (path: string, body?: unknown) => fetch(await asOwnerPost(fixture.db, path, body));
  const post = async (over: Record<string, unknown> = {}, project?: string) => json(await fetch(memberPost(token, envelope(over), '/events', project === undefined ? {} : { [PROJECT_HEADER]: project })));
  const count = (table: string) => (fixture.sqlite.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { ...fixture, env, token, windowed, fetch, owner, ownerPost, post, count };
}

describe('an archived project', () => {
  it('refuses capture on both capture routes, in each route\'s shape, by name, storing nothing', async () => {
    const r = await rig();
    expect((await json(await r.ownerPost('/api/projects/proj_1/archive'))).archived).toBe(true);
    const before = { events: r.count('events'), blobs: r.count('blobs') };

    const event = await r.post({ eventId: uuid(11) });
    expect(event).toEqual({ persisted: false, code: 'project_archived', final: false, reason: expect.stringContaining('archived') });
    const bytes = utf8('archived bytes');
    const blob = await json(await r.fetch(blobPost(r.token, await sha256HexOf(bytes), bytes)));
    expect(blob).toEqual({ stored: false, code: 'project_archived', final: false, reason: expect.stringContaining('archived') });
    expect({ events: r.count('events'), blobs: r.count('blobs') }).toEqual(before);
  });

  it('keeps credential refresh available and refuses intelligence claims', async () => {
    const r = await rig();
    await r.ownerPost('/api/projects/proj_1/archive');
    const refreshed = await json(await r.fetch(memberPost(r.windowed, {}, '/tokens/refresh')));
    expect(refreshed.refreshed).toBe(true);
    const run = await runRouteFixture('agent_arch');
    run.sqlite.run("UPDATE projects SET archived_at = 1 WHERE project_id = 'proj_1'");
    const claim = await run.post('/runs/claim', { id: 'run_arch', agentId: 'agent_arch', task: 'embedding-reconcile', capability: 'cortex' });
    expect(claim).toMatchObject({ persisted: false, code: 'no_run' });
  });

  it('is restored by unarchive: capture answers persisted again', async () => {
    const r = await rig();
    await r.ownerPost('/api/projects/proj_1/archive');
    expect((await r.post({ eventId: uuid(12) })).code).toBe('project_archived');
    expect((await json(await r.ownerPost('/api/projects/proj_1/unarchive'))).archived).toBe(false);
    expect((await r.post({ eventId: uuid(13) })).persisted).toBe(true);
  });

  it('keeps everything captured readable', async () => {
    const r = await rig();
    expect((await r.post({ eventId: uuid(15) })).persisted).toBe(true);
    await r.ownerPost('/api/projects/proj_1/archive');
    const sessions = await r.fetch(await asOwner(r.db, '/api/projects/proj_1/sessions'));
    expect(sessions.status).toBe(200);
    expect(((await json(sessions)).rows as unknown[]).length).toBe(1);
    expect((await r.fetch(await asOwner(r.db, '/api/projects/proj_1/activity'))).status).toBe(200);
  });
});
