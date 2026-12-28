import { registerBlob } from './helpers/d1.js';
import { jsonBody } from '../helpers/json-body.js';
import { describe, it, expect } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import worker from '@myco-server-worker/index.js';
import { OWNER_ENV, ownerCookie, PRINCIPAL, asOwner, asOwnerPost } from './helpers/owner.js';
import { issueMemberToken } from './helpers/member-token.js';

describe('sessions', () => {
  const seed = (e: ReturnType<typeof sqliteEnv>) => {
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, origin_path)
                  VALUES ('proj_1','s1','machine_1','tok_1',5,50,'claude-code','main','/repo'),
                         ('proj_2','s1','machine_9','tok_9',6,60,'other','feature','/elsewhere')`);
  };

  it('never serves another project\'s session under the same id', async () => {
    const e = sqliteEnv();
    seed(e);
    const res = await worker.fetch(await asOwner(e.db, '/api/projects/proj_1/sessions/s1'), { ...e.env, ...OWNER_ENV });
    expect((await res.json() as { session: { machineId: string } }).session.machineId).toBe('machine_1');
    const other = await worker.fetch(await asOwner(e.db, '/api/projects/proj_2/sessions/s1'), { ...e.env, ...OWNER_ENV });
    expect((await other.json() as { session: { machineId: string } }).session.machineId).toBe('machine_9');
  });

  it.each([
    ['context-injections', 'kind', '11:cortex:b'],
    ['unplaced', 'id', '11:session_context:cortex:11.0'],
  ] as const)('%s continues past the same delegation when an earlier one arrives in its millisecond', async (child, field, old) => {
    const e = sqliteEnv();
    seed(e);
    const add = (n: number) => e.sqlite.run(`INSERT INTO session_injections(project_id,session_id,kind,created_at,agent_label)
      VALUES ('proj_1','s1',?,11,?)`, ['cortex@00000000-0000-5000-8000-' + String(n).padStart(12, '0'), 'agent-' + n]);
    add(2); add(3);
    const read = async (cursor = '') => worker.fetch(await asOwner(e.db,
      `/api/projects/proj_1/sessions/s1/${child}?limit=1${cursor && '&cursor=' + encodeURIComponent(cursor)}`), { ...e.env, ...OWNER_ENV });
    const first = await (await read()).json() as { rows: Record<string, string>[]; cursor: string };
    expect(first.rows[0]![field]).toBe('cortex:agent-2');
    add(1);
    expect(await (await read(first.cursor)).json()).toMatchObject({ rows: [{ [field]: 'cortex:agent-3' }], cursor: null });
    for (const cursor of [old, first.cursor + 'unknown']) {
      const stale = await read(cursor);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toEqual({ error: 'stale_cursor' });
    }
    e.sqlite.close();
  });

  it('pages context receipts within the requested project and session', async () => {
    const e = sqliteEnv();
    seed(e);
    e.sqlite.run(`INSERT INTO session_injections (project_id, session_id, kind, created_at) VALUES
      ('proj_1', 's1', 'cortex', 10), ('proj_1', 's1', 'cortex-compact:1', 20),
      ('proj_1', 's1', 'cortex-compact:2', 20), ('proj_2', 's1', 'cortex-compact:99', 15)`);
    const base = '/api/projects/proj_1/sessions/s1/context-injections';
    const read = async (url: string) => worker.fetch(await asOwner(e.db, url), { ...e.env, ...OWNER_ENV });
    const response = await read(`${base}?limit=2`);
    expect(response.status).toBe(200);
    const first = await response.json() as { rows: { kind: string }[]; cursor: string };
    expect(first.rows.map((r) => r.kind)).toEqual(['cortex', 'cortex-compact:1']);
    const second = await (await read(`${base}?limit=2&cursor=${encodeURIComponent(first.cursor)}`)).json() as { rows: { kind: string }[]; cursor: string | null };
    expect(second.rows.map((r) => r.kind)).toEqual(['cortex-compact:2']);
    expect(second.cursor).toBeNull();
    e.sqlite.run("DELETE FROM session_injections WHERE project_id = 'proj_1' AND session_id = 's1' AND kind = 'cortex-compact:1'");
    expect((await read(`${base}?cursor=${encodeURIComponent(first.cursor)}`)).status).toBe(409);
    expect((await read(`${base}?cursor=garbage`)).status).toBe(400);
    expect((await read(base.replace('/s1/', '/missing/'))).status).toBe(404);
    expect((await worker.fetch(new Request(`https://s${base}`, { headers: { 'cf-connecting-ip': '1.2.3.4' } }), { ...e.env, ...OWNER_ENV })).status).toBe(401);
  });
});

describe('credentials', () => {
  it('lists without the hash, pages newest lineage first, reports what a credential wrote across projects, and revokes naming who', async () => {
    const e = sqliteEnv();
    const { issueMemberToken } = await import('./helpers/member-token.js');
    const first = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, 1_000);
    const second = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, 2_000);
    e.sqlite.run(`INSERT INTO events (project_id, event_id, session_id, token_id, kind, channel, payload, envelope_hash, created_at, received_at)
                  VALUES ('proj_1','ev1','s1',?,'prompt','cli','{}','h1',10,10), ('proj_2','ev2','s2',?,'prompt','cli','{}','h2',20,20)`, [first.tokenId, first.tokenId]);

    const listed = await worker.fetch(await asOwner(e.db, '/api/credentials?limit=1'), { ...e.env, ...OWNER_ENV });
    const raw = await listed.text();
    expect(raw).not.toContain('token_hash');
    const page = JSON.parse(raw) as { rows: { id: string }[]; cursor: string | null };
    expect(page.rows.map((t) => t.id)).toEqual([second.tokenId]);
    const next = await worker.fetch(await asOwner(e.db, `/api/credentials?limit=1&cursor=${encodeURIComponent(page.cursor!)}`), { ...e.env, ...OWNER_ENV });
    expect((await next.json() as { rows: { id: string }[] }).rows.map((t) => t.id)).toEqual([first.tokenId]);

    const activity = await worker.fetch(await asOwner(e.db, `/api/credentials/${first.tokenId}/activity`), { ...e.env, ...OWNER_ENV });
    expect((await activity.json() as { rows: { eventId: string; projectId: string }[] }).rows.map((r) => `${r.projectId}:${r.eventId}`)).toEqual(['proj_2:ev2', 'proj_1:ev1']);

    const revoked = await worker.fetch(await asOwnerPost(e.db, `/api/credentials/${first.tokenId}/revoke`), { ...e.env, ...OWNER_ENV });
    expect(await jsonBody(revoked)).toEqual({ revoked: true, revokedBy: PRINCIPAL.id });
    expect(e.sqlite.query(`SELECT revoked_by FROM member_credentials WHERE id = ?`).get(first.tokenId)).toEqual({ revoked_by: PRINCIPAL.id });
    const again = await worker.fetch(await asOwnerPost(e.db, `/api/credentials/${first.tokenId}/revoke`), { ...e.env, ...OWNER_ENV });
    expect(await jsonBody(again)).toEqual({ revoked: false, revokedBy: PRINCIPAL.id });
  });
});

describe('blob bytes', () => {
  it('serves stored bytes in scope and 404s a blob recorded under another project', async () => {
    const e = sqliteEnv();
    const key = 'a'.repeat(64);
    const token = await issueMemberToken(e.db, { memberId: PRINCIPAL.id, machineId: 'machine_1' }, Date.now());
    e.bucket.seed(registerBlob(e.sqlite, { projectId: 'proj_2', key, size: 5, mediaType: 'text/plain; charset=utf-8', tokenId: token.tokenId }), { size: 5, contentType: 'text/plain; charset=utf-8' });

    const wrong = await worker.fetch(await asOwner(e.db, `/api/projects/proj_1/blobs/${key}`), { ...e.env, ...OWNER_ENV });
    expect(wrong.status).toBe(404);

    const right = await worker.fetch(await asOwner(e.db, `/api/projects/proj_2/blobs/${key}`), { ...e.env, ...OWNER_ENV });
    expect(right.status).toBe(200);
    expect(right.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  });
});

describe('blob bytes are never executable on the owner origin', () => {
  const store = async (e: ReturnType<typeof sqliteEnv>, key: string, mediaType: string) => {
    const token = await issueMemberToken(e.db, { memberId: PRINCIPAL.id, machineId: 'machine_1' }, Date.now());
    e.bucket.seed(registerBlob(e.sqlite, { projectId: 'proj_1', key, size: 5, mediaType, tokenId: token.tokenId }), { size: 5, contentType: mediaType });
  };

  it('refuses to reflect a member-chosen html type', async () => {
    const e = sqliteEnv();
    const key = 'c'.repeat(64);
    await store(e, key, 'text/html');
    const res = await worker.fetch(await asOwner(e.db, `/api/projects/proj_1/blobs/${key}`), { ...e.env, ...OWNER_ENV });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toContain('attachment');
  });

  it('carries a no-script policy whatever the type', async () => {
    const e = sqliteEnv();
    const key = 'd'.repeat(64);
    await store(e, key, 'image/png');
    const res = await worker.fetch(await asOwner(e.db, `/api/projects/proj_1/blobs/${key}`), { ...e.env, ...OWNER_ENV });
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });

  it('keeps a raw answer out of every shared cache, served or refused', async () => {
    const e = sqliteEnv();
    const key = 'e'.repeat(64);
    await store(e, key, 'image/png');
    for (const [asked, status] of [[key, 200], ['f'.repeat(64), 404]] as const) {
      const res = await worker.fetch(await asOwner(e.db, `/api/projects/proj_1/blobs/${asked}`), { ...e.env, ...OWNER_ENV });
      expect([res.status, res.headers.get('cache-control'), res.headers.get('vary')]).toEqual([status, 'private, no-store', 'Cookie, Authorization']);
    }
  });
});

describe('finding 1 closed: an exotic session id opens', () => {
  it('serves a session whose id ingest accepts but the old grammar refused', async () => {
    const e = sqliteEnv();
    const weird = 'agent run #7 (café)+~';
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
                  VALUES ('proj_1',?,'m','t',1,2)`, [weird] as never);
    const res = await worker.fetch(
      new Request(`https://s/api/projects/proj_1/sessions/${encodeURIComponent(weird)}`, { headers: { cookie: await ownerCookie(e.db), 'cf-connecting-ip': '1.2.3.4' } }),
      { ...e.env, ...OWNER_ENV }
    );
    expect(res.status).toBe(200);
    expect((await res.json() as { session: { sessionId: string } }).session.sessionId).toBe(weird);
  });
});
