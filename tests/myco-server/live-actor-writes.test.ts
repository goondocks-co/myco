import { indexFixture } from './helpers/vector-index.js';
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { commit } from '@myco-server-worker/db/index.js';
import { membershipChange } from '@myco-server-worker/db/identity/project-memberships.js';
import { revokeMember } from '@myco-server-worker/auth/members-admin.js';
import { bootstrapOwnership } from '@myco-server-worker/db/identity/ownership.js';
import { sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { OWNER_ENV, ownerCookie, settingsRevisionHeaders } from './helpers/owner.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { changingAt, storingCall } from './helpers/store-faults.js';

const OWNER = 'mem_machine_1';
const ADMIN = 'mem_machine_2';
const MEMBER = 'mem_machine_3';
const WRAP_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

type Operation = { name: string; method: string; path: string; body?: unknown; seed?: string; status?: number };

function snapshot(f: ReturnType<typeof sqliteEnv>) {
  const unpublished = new Set(f.sqlite.query<{ key: string }, []>('SELECT key FROM backup_publications').all().map(row => row.key));
  return { objects: [...f.bucket.objects.keys()].filter(key => !unpublished.has(key)), rows: Object.fromEntries(['deployment_settings', 'deployment_setting_resets', 'embedding_switches', 'project_capabilities', 'projects', 'deployment_secrets', 'agent_runs', 'agents', 'member_credentials', 'members', 'backups', 'restore_jobs', 'github_app_accounts', 'recovery_forget_commands',
    'session_tombstones', 'session_deletion_jobs', 'external_grants', 'spores', 'resolution_events', 'storage_cleanup_state', "schema_meta WHERE key LIKE 'maintenance.%'"]
    .map(table => [table, f.sqlite.query(table === 'members' ? 'SELECT COUNT(*) AS n FROM members' : `SELECT * FROM ${table} ORDER BY 1, 2`).all()])) };
}

/** A Deployment with an owner, an admin and a member; `owned: false` leaves the owner to be chosen. */
async function setup(owned = true) {
  const f = sqliteEnv({ workerLogin: true });
  f.sqlite.run("UPDATE members SET role = 'admin', github_id = '9002' WHERE id = ?", [ADMIN]);
  f.sqlite.run("UPDATE members SET role = 'member', github_id = '9003' WHERE id = ?", [MEMBER]);
  if (owned) await bootstrapOwnership(f.db, OWNER, OWNER, '0', Date.now());
  turnOnGatedCapabilities(f.sqlite);
  await deploymentSecretStore(f.db, wrappingKeyFromText(async () => WRAP_KEY, 'test')).put('anthropic', 'synthetic-subscription', OWNER, 1);
  return f;
}

async function send(f: ReturnType<typeof sqliteEnv>, operation: Operation, sub = '9002') {
  return worker.fetch(new Request(`https://s${operation.path}`, {
    method: operation.method,
    headers: { cookie: await ownerCookie(f.db, Date.now(), sub), origin: 'https://s', 'cf-connecting-ip': '1.2.3.4', 'content-type': 'application/json', ...await settingsRevisionHeaders(f.db, operation.path, operation.body) },
    ...(operation.body === undefined ? {} : { body: JSON.stringify(operation.body) }),
  }), { ...f.env, ...OWNER_ENV, VECTORIZE: indexFixture(), AI: { run: async () => ({ data: [[1, 0]] }) }, HARNESS_LAUNCH_MODE: 'record', SECRET_WRAP_KEY: { get: async () => WRAP_KEY },
    RECOVERY_BUCKET: f.env.BUCKET,
    RECOVERY: { idFromName: () => 'fixture', get: () => ({ status: async () => ({ unsettledExport: null }), forgetUnsettledExport: async (id: string) => {
      expect(f.sqlite.query('SELECT actor_id AS asker FROM recovery_forget_commands WHERE id=?').get(id)).toEqual({ asker: ADMIN });
      return { forgotten: null };
    } }) },
  });
}

type Fixture = Awaited<ReturnType<typeof setup>>;

/** Every row these writes touch, in full: what a refused write leaves as it was. */
function stored(f: Fixture) {
  return {
    ...snapshot(f).rows,
    ...Object.fromEntries(['members', 'deployment_ownership', 'deployment_ownership_audit', 'member_role_audit'].map(table => [table, f.sqlite.query(`SELECT * FROM ${table} ORDER BY rowid`).all()])),
  };
}

/**
 * A request sent on a fresh Deployment with `change` landing just before the call that stores its write: the call is
 * found on another fresh Deployment by what the uninterrupted request stores, never by the SQL it sends.
 */
async function raced(options: {
  prepare?: (f: Fixture) => unknown; request: (f: Fixture) => Promise<Response>; change: (f: Fixture) => void;
  owned?: boolean;
}): Promise<{ f: Fixture; response: Response; unchanged: () => void; landed: boolean }> {
  const observed = await setup(options.owned);
  let at = 0;
  try {
    await options.prepare?.(observed);
    at = await storingCall(observed.env.MYCO_DB, async (store) => { observed.env.MYCO_DB = store; await options.request(observed); }, () => stored(observed));
  } finally { observed.sqlite.close(); }
  expect(at).toBeGreaterThan(0);
  const f = await setup(options.owned);
  await options.prepare?.(f);
  const kept = (fixture: Fixture) => {
    const { members, ...rows } = stored(fixture);
    return { rows, members: members.length, objects: snapshot(fixture).objects };
  };
  const before = kept(f);
  const landing = changingAt(f.env.MYCO_DB, at, () => options.change(f));
  f.env.MYCO_DB = landing.store;
  return { f, response: await options.request(f), unchanged: () => expect(kept(f)).toEqual(before), landed: landing.landed() };
}

describe('live authority at administrative writes', () => {
  const demote = (f: Fixture) => f.sqlite.run("UPDATE members SET role='member' WHERE id=?", [ADMIN]);
  it('owner bootstrap preserves a late revision conflict on demotion', async () => {
    const { f, response, unchanged, landed } = await raced({
      owned: false, change: demote,
      request: f => send(f, { name: 'owner bootstrap', method: 'POST', path: '/api/ownership', body: { revision: '0', ownerMemberId: OWNER } }),
    });
    try {
      expect(landed).toBe(true);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'revision_conflict' });
      unchanged();
    } finally { f.sqlite.close(); }
  });

  for (const [name, change, status, error] of [
    ['another revocation', (f: Fixture) => revokeMember(f.db, MEMBER, OWNER, Date.now()), 409, 'already_revoked'],
    ['a change to the acting admin’s Projects', (f: Fixture) => commit(f.db, ...membershipChange({
      actorId: OWNER, memberId: ADMIN, projectId: 'proj_1', via: 'add', revision: 0, now: Date.now(),
    })), 409, 'revision_conflict'],
    ['admin demotion', demote, 403, 'not_admin'],
  ] as const) {
    it(`member revocation reports the refusal after ${name}`, async () => {
      const { f, response, unchanged, landed } = await raced({
        request: f => send(f, { name: 'member revoke', method: 'POST', path: `/api/members/${MEMBER}/revoke`, body: {} }),
        change,
      });
      try {
        expect(landed).toBe(true);
        expect(response.status).toBe(status);
        expect(await response.json()).toMatchObject({ error });
        unchanged();
        expect(f.sqlite.query('SELECT revoked_by FROM members WHERE id=?').get(MEMBER))
          .toEqual({ revoked_by: error === 'already_revoked' ? OWNER : null });
      } finally { f.sqlite.close(); }
    });
  }
  for (const operation of ['ownership transfer', 'member role'] as const) {
    it(`${operation}: a late owner revocation preserves its writer's refusal`, async () => {
      const { f, response, unchanged, landed } = await raced({
        request: f => send(f, {
          method: 'POST', name: operation,
          path: operation === 'ownership transfer' ? '/api/ownership/transfer' : `/api/members/${ADMIN}/role`,
          body: {
            member_id: ADMIN, ...(operation === 'member role' ? { role: 'member' } : {}),
            expected_revision: operation === 'ownership transfer' ? String((f.sqlite.query('SELECT revision FROM deployment_ownership').get() as { revision: number }).revision) : '0',
          },
        }, '583231'),
        change: f => f.sqlite.run('UPDATE members SET revoked_at=1 WHERE id=?', [OWNER]),
      });
      try {
        expect(landed).toBe(true);
        expect(response.status).toBe(409);
        expect(await response.json() as Record<string, unknown>).toEqual({ error: 'revision_conflict' });
        unchanged();
        expect(f.sqlite.query('SELECT role FROM members WHERE id=?').get(ADMIN)).toEqual({ role: 'admin' });
      } finally { f.sqlite.close(); }
    });
  }
});
