import { runnerCredential } from './helpers/worker-principal.js';
/**
 * What Status can say about workers, and what it must refuse to say.
 *
 * A lease is a fact about a busy worker; everything else here is a worker's own
 * report, recorded by the claim it already makes. These gates hold the line
 * between the two: busy comes from a live lease and never from a stored claim
 * reason, an idle worker is distinguishable from no worker, a credential that
 * can no longer take work does not read as ready, and a Deployment that cannot
 * read its own store answers "not known" rather than "none attached".
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/entry/cloudflare.js';
import { issueMemberToken } from './helpers/member-token.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { CONTACT_THROTTLE_MS } from '@myco-server-worker/constants.js';
import { CONTACT_RECENT_MS } from '@myco-server-worker/core/worker-contacts.js';
import { memberHeaders, sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV, asOwner, asOwnerPut } from './helpers/owner.js';

const NOW = 1_800_000_000_000;

function post(token: string, path: string, body: unknown): Request {
  return new Request(`https://s${path}`, { method: 'POST', headers: memberHeaders(token, { 'x-myco-now': String(NOW) }), body: JSON.stringify(body) });
}

async function rig() {
  const e = sqliteEnv();
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  await ensureMember(e.db, HARNESS_MEMBER_ID, NOW, 'member', 'harness runtime');
  const admin = async (id: string, machineId: string) => {
    await ensureMember(e.db, id, NOW, 'admin', id);
    const minted = await issueMemberToken(e.db, { memberId: id, machineId }, NOW);
    return minted;
  };
  const json = async (req: Request) => {
    const res = await worker.fetch(req, e.env);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { e, admin, json };
}

/** The offer an ordinary laptop worker makes: one harness logged in, one present but not. */
const OFFER = [{ id: 'codex', authenticated: true }, { id: 'claude-code', authenticated: false }];

describe('what Status answers about workers', () => {
  it('carries the fleet, the queue and an availability flag the panel reads first', async () => {
    const r = await rig();
    const worker1 = await runnerCredential(r.e.db, 'sirkirby-mbp', Date.now());
    await r.json(post(worker1.token, '/worker/claim', { harnesses: OFFER, capabilities: ['repository-checkout'] }));

    const res = await worker.fetch(await asOwner(r.e.db, '/api/status'), { ...r.e.env, ...OWNER_ENV });
    const body = await res.json() as { workers: { available: boolean; workersBusy: number; runsQueued: number; recentWithinMs: number; fleet: Record<string, unknown>[] } };
    expect(body.workers.available).toBe(true);
    expect(body.workers.recentWithinMs).toBe(CONTACT_RECENT_MS);
    expect(body.workers.fleet).toHaveLength(1);
    expect(body.workers.fleet[0]).toMatchObject({ runner: { id: worker1.principal.runnerId }, lastReason: 'no_work', busy: null, eligible: true });
    // No token value and no credential environment ever travels on this surface.
    expect(JSON.stringify(body.workers)).not.toContain(worker1.token);
  });

  it('omits a retired setting inserted after migration and refuses its writes', async () => {
    const r = await rig();
    r.e.sqlite.run(`INSERT OR REPLACE INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.harnesses.codex.credential','"deployment"',1,'historic')`);
    const written = await worker.fetch(await asOwnerPut(r.e.db, '/api/settings/agent.harnesses.codex.credential', { value: 'replacement' }), { ...r.e.env, ...OWNER_ENV });
    expect(written.status).toBe(400);

    const res = await worker.fetch(await asOwner(r.e.db, '/api/settings'), { ...r.e.env, ...OWNER_ENV });
    const body = await res.json() as { leaves: { leaf: string; value: unknown; configured: boolean }[] };
    expect(body.leaves.find((l) => l.leaf === 'agent.harnesses.codex.credential')).toBeUndefined();
    expect(r.e.sqlite.query("SELECT value FROM deployment_settings WHERE leaf = 'agent.harnesses.codex.credential'").get()).toEqual({ value: '"deployment"' });
  });

  it('answers unavailable rather than zero workers when the store cannot be read', async () => {
    const r = await rig();
    r.e.sqlite.run(`DROP TABLE runner_contacts`);
    const res = await worker.fetch(await asOwner(r.e.db, '/api/status'), { ...r.e.env, ...OWNER_ENV });
    const body = await res.json() as { workers: { available: boolean; fleet: unknown[] | null; runsQueued: number | null; workersBusy: number | null } };
    expect(body.workers.available).toBe(false);
    expect(body.workers.fleet).toBeNull();
    expect(body.workers.runsQueued).toBeNull();
    expect(body.workers.workersBusy).toBeNull();
  });
});
