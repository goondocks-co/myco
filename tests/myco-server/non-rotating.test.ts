import { runningEnv as sqliteEnv } from './helpers/running-env.js';

/**
 * A credential its issuer minted not to rotate (#1420).
 *
 * An orchestrator hands one token to every sandbox it starts through
 * `MYCO_MEMBER_TOKEN`, so the issuer marks it non-rotating at mint and the
 * refresh route refuses it before it authenticates a rotation: a holder of a
 * copy, live or lapsed, can mint no successor and so can never fork the
 * lineage, and no holder can revoke it under the others. It lives out its TTL
 * or a Stop. A credential that rotates — every credential a join mints —
 * rotates and is replay-revoked exactly as before.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { LINEAGE_REPLAY_REVOKER, MEMBER_TOKEN_TTL_MS, NO_RUNTIME_CLAIMS } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from './helpers/member-token.js';
import { NON_ROTATING_AUTHORITY } from '@myco-server-worker/pipeline.js';
import { ROUTES } from '@myco-server-worker/routes.js';

import { memberHeaders, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { OWNER_ENV } from './helpers/owner.js';
import { PROJECT_HEADER, PROTOCOL_HEADER, SERVER_PROTOCOL } from '@myco-server-worker/constants.js';

import { envelope, uuid } from './helpers/fixtures.js';
import { jsonBody } from '../helpers/json-body.js';

const MEMBER = { memberId: 'mem_machine_1', machineId: 'machine_1' };
const DAY_MS = 24 * 60 * 60 * 1000;

const refreshRequest = (token: string, ip = '1.2.3.4') => new Request('https://s/tokens/refresh', {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': ip, 'content-type': 'application/json', [PROTOCOL_HEADER]: String(SERVER_PROTOCOL) },
  body: '{}',
});
const post = (token: string, n: number, ip = '1.2.3.4') => new Request('https://s/events', {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': ip, [PROJECT_HEADER]: 'proj_1', [PROTOCOL_HEADER]: String(SERVER_PROTOCOL) },
  body: JSON.stringify(envelope({ eventId: uuid(n) })),
});

type Env = ReturnType<typeof sqliteEnv>;
/** Every credential row, in a form two snapshots compare on. */
const rows = (e: Env) => e.sqlite.query(`SELECT id, predecessor_id, lineage_root, revoked_at, revoked_by, first_used_at, expires_at, rotates FROM member_credentials ORDER BY id`).all();
const liveRows = (e: Env) => e.sqlite.query(`SELECT id FROM member_credentials WHERE revoked_at IS NULL`).all() as { id: string }[];

/** A non-rotating credential issued `ageMs` ago. */
async function envCredential(ageMs: number) {
  const e = sqliteEnv({ workerLogin: true });
  turnOnGatedCapabilities(e.sqlite);
  const issued = await issueMemberToken(e.db, MEMBER, Date.now() - ageMs, null, NO_RUNTIME_CLAIMS, { rotates: false });
  return { e, issued };
}

describe('a credential minted not to rotate', () => {

  it('expired: the one route that admits a lapsed token still refuses it, mints nothing and changes no row', async () => {
    const { e, issued } = await envCredential(MEMBER_TOKEN_TTL_MS + DAY_MS);
    const before = rows(e);

    const refused = await worker.fetch(refreshRequest(issued.token), e.env);
    expect(await jsonBody(refused)).toMatchObject({ refreshed: false, code: 'non_rotating' });
    // Past its TTL it writes nothing anywhere else either.
    expect((await worker.fetch(post(issued.token, 1), e.env)).status).toBe(401);

    expect(rows(e)).toEqual(before);
  });

  it('copied: a second holder cannot fork it — every holder is refused rotation, the original stays the only live row, and both keep capturing until the TTL', async () => {
    const { e, issued } = await envCredential(6 * DAY_MS);
    const before = rows(e);

    // The thief asks first, the owner after; neither rotation lands.
    for (const ip of ['9.9.9.9', '1.2.3.4', '9.9.9.9']) {
      const res = await worker.fetch(refreshRequest(issued.token, ip), e.env);
      expect(await jsonBody(res)).toMatchObject({ refreshed: false, code: 'non_rotating' });
    }
    expect(rows(e)).toEqual(before);
    expect(liveRows(e)).toEqual([{ id: issued.tokenId }]);

    // A copy is not detectable as a replay — there is no successor to be superseded by — so nothing is revoked.
    const owner = await worker.fetch(post(issued.token, 2), e.env);
    const thief = await worker.fetch(post(issued.token, 3, '9.9.9.9'), e.env);
    expect([(await owner.json() as Record<string, unknown>).persisted, (await thief.json() as Record<string, unknown>).persisted]).toEqual([true, true]);
    expect(e.sqlite.query(`SELECT COUNT(*) c FROM member_credentials WHERE revoked_by = ?`).get(LINEAGE_REPLAY_REVOKER)).toEqual({ c: 0 });
  });

  it('a Stop still ends it: once revoked it answers 401 on the refresh route and mints nothing', async () => {
    const { e, issued } = await envCredential(6 * DAY_MS);
    e.sqlite.query(`UPDATE member_credentials SET revoked_at = ?, revoked_by = 'mem_admin' WHERE id = ?`).run(Date.now(), issued.tokenId);
    const before = rows(e);

    expect((await worker.fetch(refreshRequest(issued.token), e.env)).status).toBe(401);
    expect(rows(e)).toEqual(before);
  });
});

describe('every route that mints an authority able to outlive the credential (#1420)', () => {
  const linkRequest = (token: string) => new Request('https://s/members/link-github', { method: 'POST', headers: memberHeaders(token), body: '{}' });
  const linkKeys = (e: Env) => (e.sqlite.query(`SELECT COUNT(*) c FROM identity_link_authorities`).get() as { c: number }).c;

  it('refuses every authority door before its handler for a non-rotating credential', async () => {
    const { e, issued } = await envCredential(DAY_MS);
    try {
      const doors = ROUTES.filter(route => route.auth === 'member' && 'mintsAuthority' in route && route.mintsAuthority);
      expect(doors.length).toBeGreaterThan(0);
      for (const route of doors) {
        const response = await worker.fetch(new Request('https://s' + route.path.replace('{projectId}', 'proj_1').replace('{memberId}', 'mem_machine_2'), {
          method: route.method, headers: memberHeaders(issued.token), body: '{}',
        }), e.env);
        expect(await jsonBody(response), route.path).toMatchObject({ code: 'non_rotating' });
      }
    } finally { e.sqlite.close(); }
  });

  it('refuses a GitHub link key to a credential that does not rotate, live, and mints no key, on a Deployment with no linked admin', async () => {
    const { e, issued } = await envCredential(DAY_MS);
    e.sqlite.query(`UPDATE members SET github_id = NULL`).run();
    const res = await worker.fetch(linkRequest(issued.token), { ...e.env, ...OWNER_ENV });
    expect(await jsonBody(res)).toEqual({ persisted: false, code: 'non_rotating', reason: NON_ROTATING_AUTHORITY });
    expect(linkKeys(e)).toBe(0);
  });
});
