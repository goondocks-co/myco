import { describe, expect, it } from 'bun:test';
import { createServer } from '@myco-server-worker/pipeline.js';
import { nameMemberFromLogin, revokeMember } from '@myco-server-worker/auth/members-admin.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';

describe('auth setup refusals', () => {
  it('records the login once, keeps named repeated auth/me reads free of writes, and records a changed login', async () => {
    const e = sqliteEnv();
    try {
      const server = createServer({ now: Date.now, sourceOf: () => '192.0.2.4', fetchImpl: () => { throw new Error('no OAuth'); } });
      const cookie = await ownerCookie(e.db);
      const me = () => server.handleRequest(new Request('https://s/auth/me', { headers: { cookie } }), { ...e.serverEnv, secrets: OWNER_ENV });
      // The member's carried label is its machine's id, so the first sign-in names it by its login.
      expect(await (await me()).json()).toMatchObject({ member: { label: 'octocat' } });
      expect(e.sqlite.query("SELECT value FROM schema_meta WHERE key = 'github_login:583231'").get()).toEqual({ value: 'octocat' });
      const stored = Buffer.from(e.sqlite.serialize());
      for (let n = 0; n < 2; n++) {
        expect(await (await me()).json()).toMatchObject({ member: { label: 'octocat' } });
      }
      expect(Buffer.from(e.sqlite.serialize()).equals(stored)).toBe(true);
      e.sqlite.run("UPDATE schema_meta SET value = 'old-login' WHERE key = 'github_login:583231'");
      expect((await me()).status).toBe(200);
      expect(e.sqlite.query("SELECT value FROM schema_meta WHERE key = 'github_login:583231'").get()).toEqual({ value: 'octocat' });
    } finally { e.sqlite.close(); }
  });

  it('deletes only the revoked member login in the admitted revocation batch', async () => {
    const e = sqliteEnv();
    try {
      e.sqlite.run("UPDATE deployment_ownership SET member_id = 'mem_machine_1', revision = revision + 1 WHERE id = 1");
      e.sqlite.run("UPDATE members SET github_id = '770001', role = 'member' WHERE id = 'mem_machine_2'");
      await nameMemberFromLogin(e.db, 'mem_machine_1', '583231', 'octocat');
      await nameMemberFromLogin(e.db, 'mem_machine_2', '770001', 'departing');
      expect(await revokeMember(e.db, 'mem_machine_1', 'mem_machine_1', 123)).toEqual({ ok: false, reason: 'active_owner' });
      expect(e.sqlite.query("SELECT value FROM schema_meta WHERE key = 'github_login:583231'").get()).toEqual({ value: 'octocat' });
      expect(await revokeMember(e.db, 'mem_machine_2', 'mem_machine_1', 124)).toEqual({ ok: true });
      expect(e.sqlite.query("SELECT key FROM schema_meta WHERE key LIKE 'github_login:%'").all()).toEqual([{ key: 'github_login:583231' }]);
    } finally { e.sqlite.close(); }
  });

  it('records no login or label from an account that no longer owns the member', async () => {
    const e = sqliteEnv();
    try {
      e.sqlite.run("UPDATE members SET github_id = 'new-account', label = NULL WHERE id = 'mem_machine_1'");
      expect(await nameMemberFromLogin(e.db, 'mem_machine_1', 'old-account', 'stale-login')).toBeNull();
      expect(e.sqlite.query("SELECT label FROM members WHERE id = 'mem_machine_1'").get()).toEqual({ label: null });
      expect(e.sqlite.query("SELECT value FROM schema_meta WHERE key LIKE 'github_login:%'").all()).toEqual([]);
    } finally { e.sqlite.close(); }
  });
});
