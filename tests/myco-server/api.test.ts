import { registerBlob } from './helpers/d1.js';
import { jsonBody } from '../helpers/json-body.js';
import { describe, it, expect } from 'bun:test';
import { publishFixture, sqliteEnv } from './helpers/fixtures.js';
import worker from '@myco-server-worker/index.js';
import { MEMBER_PRINCIPAL, MEMBER_SUB, OWNER_ENV, ownerCookie, PRINCIPAL, asOwner, asOwnerPost, seedMemberRoleAccount } from './helpers/owner.js';
import { MEMBER_TOKEN_PATTERN } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from './helpers/member-token.js';

describe('GET /api/projects', () => {
  it('lists projects for the owner', async () => {
    const e = sqliteEnv();
    const res = await worker.fetch(await asOwner(e.db, '/api/projects'), { ...e.env, ...OWNER_ENV });
    expect(res.status).toBe(200);
    expect((await res.json() as { projects: { projectId: string }[] }).projects.map((p) => p.projectId).sort()).toEqual(['proj_1', 'proj_2']);
  });

  it('refuses an anonymous caller', async () => {
    const e = sqliteEnv();
    const res = await worker.fetch(new Request('https://s/api/projects', { headers: { 'cf-connecting-ip': '1.2.3.4' } }), { ...e.env, ...OWNER_ENV });
    expect(res.status).toBe(401);
  });
});

describe('sessions', () => {
  const seed = (e: ReturnType<typeof sqliteEnv>) => {
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, origin_path)
                  VALUES ('proj_1','s1','machine_1','tok_1',5,50,'claude-code','main','/repo'),
                         ('proj_2','s1','machine_9','tok_9',6,60,'other','feature','/elsewhere')`);
  };

  it('returns a session with the facts that identify the run', async () => {
    const e = sqliteEnv();
    seed(e);
    const res = await worker.fetch(await asOwner(e.db, '/api/projects/proj_1/sessions/s1'), { ...e.env, ...OWNER_ENV });
    expect(res.status).toBe(200);
    const body = await res.json() as { session: Record<string, unknown>; counts: Record<string, number> };
    expect(body.session).toMatchObject({
      sessionId: 's1', machineId: 'machine_1', createdByTokenId: 'tok_1',
      agent: 'claude-code', branch: 'main', originPath: '/repo',
    });
    expect(body.counts).toEqual({ prompts: 0, promptEntries: 0, userPrompts: 0, toolCalls: 0, failedTools: 0, mycoCalls: 0, responses: 0, plans: 0, attachments: 0 });
  });

  it('never serves another project\'s session under the same id', async () => {
    const e = sqliteEnv();
    seed(e);
    const res = await worker.fetch(await asOwner(e.db, '/api/projects/proj_1/sessions/s1'), { ...e.env, ...OWNER_ENV });
    expect((await res.json() as { session: { machineId: string } }).session.machineId).toBe('machine_1');
    const other = await worker.fetch(await asOwner(e.db, '/api/projects/proj_2/sessions/s1'), { ...e.env, ...OWNER_ENV });
    expect((await other.json() as { session: { machineId: string } }).session.machineId).toBe('machine_9');
  });

  it('answers 404 for an unknown session, and for a session outside the scope', async () => {
    const e = sqliteEnv();
    seed(e);
    for (const path of ['/api/projects/proj_1/sessions/nope', '/api/projects/proj_missing/sessions/s1']) {
      const res = await worker.fetch(await asOwner(e.db, path), { ...e.env, ...OWNER_ENV });
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
      expect(await jsonBody(res)).toEqual({ error: 'not_found' });
    }
  });

  it('refuses a malformed cursor rather than silently serving page one', async () => {
    const e = sqliteEnv();
    const res = await worker.fetch(await asOwner(e.db, '/api/projects/proj_1/sessions?cursor=garbage'), { ...e.env, ...OWNER_ENV });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'bad_request' });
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

describe('session turns', () => {
  const P1 = '00000000-0000-7000-8000-000000000001';
  const P2 = '00000000-0000-7000-8000-000000000002';
  const seed = (e: ReturnType<typeof sqliteEnv>) => {
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at)
                  VALUES ('proj_1','s1','machine_1','tok_1',5,50,'claude-code','main',5), ('proj_1','s2','machine_1','tok_1',6,60,'codex','fix',6)`);
    e.sqlite.run(`UPDATE sessions SET ended_at = 70 WHERE session_id = 's2'`);
    e.sqlite.run(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,? AS prompt_id,'s1' AS session_id,'e1' AS event_id,'user' AS origin,'first' AS text,'h1' AS content_hash,10 AS created_at,10 AS updated_at,'tok_1' AS token_id,10 AS received_at) UNION ALL SELECT 'proj_1','e2','s1','tok_1','prompt','cli',json_object('promptId',?,'text','<system-reminder/>','origin','system'),'h2',20,20`, [P1, P2]);
    e.sqlite.run(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'tool.use','cli',json_object('toolCallId',tool_call_id,'promptId',prompt_id,'toolName',tool_name,'success',success),'hash',created_at,received_at FROM (SELECT 'proj_1' AS project_id,'s1' AS session_id,'tc1' AS tool_call_id,'ev1' AS event_id,? AS prompt_id,'Read' AS tool_name,1 AS success,11 AS created_at,'tok_1' AS token_id,11 AS received_at) UNION ALL SELECT 'proj_1','ev2','s1','tok_1','tool.use','cli',json_object('toolCallId','tc2','promptId',?,'toolName','Bash','success',1),'h2',21,21`, [P1, P2]);
  };
  const get = async (e: ReturnType<typeof sqliteEnv>, path: string) => worker.fetch(await asOwner(e.db, path), { ...e.env, ...OWNER_ENV });

  it('refuses an unknown origin and a malformed cursor, and answers not found outside the scope', async () => {
    const e = sqliteEnv();
    seed(e);
    expect((await get(e, '/api/projects/proj_1/sessions/s1/turns?origins=human')).status).toBe(400);
    expect((await get(e, '/api/projects/proj_1/sessions/s1/turns?cursor=garbage')).status).toBe(400);
    expect((await get(e, '/api/projects/proj_2/sessions/s1/turns')).status).toBe(404);
    expect((await get(e, `/api/projects/proj_1/sessions/s2/turns/${P1}`)).status).toBe(404);
    expect((await get(e, `/api/projects/proj_1/sessions/s2/turns/${P1}/tool-calls`)).status).toBe(404);
  });

  it('titles a session on an owner\'s ask, queuing the run for a worker, and finds nothing outside the scope', async () => {
    const e = sqliteEnv();
    seed(e);
    await publishFixture(e);
    const asked = Date.now();
    const res = await worker.fetch(await asOwnerPost(e.db, '/api/projects/proj_1/sessions/s1/title'), { ...e.env, ...OWNER_ENV });
    expect(res.status).toBe(200);
    // A worker claims the run from the queue, so the ask needs no runtime bound: it answers the queued run by id and spends the session's claim.
    const answered = await res.json() as { outcome: string; runId: string };
    expect(answered.outcome).toBe('queued');
    expect(e.sqlite.query(`SELECT status, task, held_by AS heldBy, dispatched_by AS dispatchedBy FROM agent_runs WHERE project_id = 'proj_1' AND id = ?`).get(answered.runId))
      .toEqual({ status: 'queued', task: 'title-summary', heldBy: 'worker', dispatchedBy: null });
    const stamped = e.sqlite.query(`SELECT titled_at AS titledAt FROM sessions WHERE project_id = 'proj_1' AND session_id = 's1'`).get() as { titledAt: number };
    expect(stamped.titledAt).toBeGreaterThanOrEqual(asked);
    expect((await worker.fetch(await asOwnerPost(e.db, '/api/projects/proj_2/sessions/s2/title'), { ...e.env, ...OWNER_ENV })).status).toBe(404);
    expect((await worker.fetch(await asOwnerPost(e.db, '/api/projects/proj_1/sessions/absent/title'), { ...e.env, ...OWNER_ENV })).status).toBe(404);
  });

  it('sets a plan\'s status as the signed-in member, refuses a status outside the writable set, and finds nothing outside the session', async () => {
    const e = sqliteEnv();
    seed(e);
    seedMemberRoleAccount(e.sqlite);
    const key = '00000000-0000-5000-8000-000000000002';
    e.sqlite.run(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, content, content_hash, status, created_at, updated_at, token_id, received_at)
                  VALUES ('proj_1',?,'s1','ep1','machine_1','- [ ] a','h','active',10,10,'tok_1',10)`, [key]);
    const post = async (path: string, body: unknown) => worker.fetch(await asOwnerPost(e.db, path, body), { ...e.env, ...OWNER_ENV });
    const res = await post(`/api/projects/proj_1/sessions/s1/plans/${key}/status`, { status: 'completed' });
    expect(res.status).toBe(200);
    const body = await res.json() as { plan: { status: string; updatedBy: string | null; progress: string; updatedAt: number } };
    expect([body.plan.status, body.plan.updatedBy, body.plan.progress, body.plan.updatedAt > 10]).toEqual(['completed', PRINCIPAL.id, '0/1', true]);
    const memberRes = await worker.fetch(new Request(`https://s/api/projects/proj_1/sessions/s1/plans/${key}/status`, {
      method: 'POST',
      headers: { cookie: await ownerCookie(e.db, Date.now(), MEMBER_SUB), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'in_progress' }),
    }), { ...e.env, ...OWNER_ENV });
    expect(memberRes.status).toBe(200);
    expect((await memberRes.json() as { plan: { status: string; updatedBy: string } }).plan)
      .toMatchObject({ status: 'in_progress', updatedBy: MEMBER_PRINCIPAL.id });
    expect((await post(`/api/projects/proj_1/sessions/s1/plans/${key}/status`, { status: 'all' })).status).toBe(400);
    expect((await post(`/api/projects/proj_1/sessions/s1/plans/${key}/status`, 'nope')).status).toBe(400);
    expect((await post(`/api/projects/proj_1/sessions/s2/plans/${key}/status`, { status: 'active' })).status).toBe(404);
    expect((await post(`/api/projects/proj_1/sessions/s1/plans/00000000-0000-5000-8000-000000000009/status`, { status: 'active' })).status).toBe(404);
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

  it('denial of enrollment is attributable, not prevented: one member can revoke another\'s credential, and the record names who did', async () => {
    const e = sqliteEnv();
    const { issueMemberToken } = await import('./helpers/member-token.js');
    const theirs = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, 1_000);
    const revoked = await worker.fetch(await asOwnerPost(e.db, `/api/credentials/${theirs.tokenId}/revoke`), { ...e.env, ...OWNER_ENV });
    expect(await jsonBody(revoked)).toEqual({ revoked: true, revokedBy: PRINCIPAL.id });
    expect(e.sqlite.query(`SELECT member_id, revoked_by FROM member_credentials WHERE id = ?`).get(theirs.tokenId))
      .toEqual({ member_id: 'mem_machine_2', revoked_by: PRINCIPAL.id });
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

describe('GET /api/status', () => {
  it('reports schema agreement and every capability present', async () => {
    const e = sqliteEnv();
    const res = await worker.fetch(await asOwner(e.db, '/api/status'), { ...e.env, ...OWNER_ENV });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      schema: { matches: boolean; found: number };
      target: string | null;
      capabilities: { capability: string; label: string; present: boolean; operatorNames: string[] }[];
    };
    expect(body.schema.matches).toBe(true);
    // The Worker names its target, which is how the dashboard gives Cloudflare-specific advice.
    expect(body.target).toBe('cloudflare');
    // A bare test env binds no harness runtime; that capability is reported absent, by the binding an operator adds.
    expect(body.capabilities.filter((c) => !c.present).map((c) => [c.capability, c.operatorNames])).toEqual([['harness-runtime', []]]);
    expect(body.capabilities.map((c) => c.capability).sort())
      .toEqual(['blob-store', 'harness-runtime', 'rate-limiting', 'relational-store']);
  });

  it('reports the capability a dropped binding took with it, and which name to fix', async () => {
    const e = sqliteEnv();
    const { BUCKET: _dropped, ...withoutBucket } = e.env as Record<string, unknown>;
    const res = await worker.fetch(await asOwner(e.db, '/api/status'), { ...withoutBucket, ...OWNER_ENV } as never);
    const body = await res.json() as {
      capabilities: { capability: string; label: string; present: boolean; operatorNames: string[] }[];
    };

    const absent = body.capabilities.filter((c) => !c.present && c.capability !== 'harness-runtime');
    expect(absent.map((c) => c.capability)).toEqual(['blob-store']);
    // Product wording for the statement, operator wording for the fix.
    expect(absent[0]!.label).toBe('Blob storage');
    expect(absent[0]!.operatorNames).toEqual(['BUCKET']);
  });
});

describe('project creation', () => {
  it('onboards a project, and the owner then mints an invitation for its runtime', async () => {
    const e = sqliteEnv();
    e.sqlite.run("UPDATE deployment_ownership SET member_id = 'mem_machine_1', revision = 1 WHERE id = 1");
    const created = await worker.fetch(await asOwnerPost(e.db, '/api/projects', { projectId: 'proj_new', name: 'New' }), { ...e.env, ...OWNER_ENV });
    expect(created.status).toBe(201);
    const minted = await worker.fetch(await asOwnerPost(e.db, '/api/enrollment', { memberId: 'mem_machine_1' }), { ...e.env, ...OWNER_ENV });
    expect(minted.status).toBe(201);
  });

  it('refuses a duplicate and an out-of-grammar id', async () => {
    const e = sqliteEnv();
    const dupe = await worker.fetch(await asOwnerPost(e.db, '/api/projects', { projectId: 'proj_1', name: 'One' }), { ...e.env, ...OWNER_ENV });
    expect(dupe.status).toBe(400);
    for (const projectId of ['..', 'has space', 'x'.repeat(65), '']) {
      const res = await worker.fetch(await asOwnerPost(e.db, '/api/projects', { projectId, name: 'n' }), { ...e.env, ...OWNER_ENV });
      expect({ projectId, status: res.status }).toEqual({ projectId, status: 400 });
    }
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

  it('leaves every other response no-store', async () => {
    const e = sqliteEnv();
    const res = await worker.fetch(await asOwner(e.db, '/api/projects'), { ...e.env, ...OWNER_ENV });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});

describe('owner request bodies are bounded', () => {
  it('refuses a body over the cap the member path enforces', async () => {
    const e = sqliteEnv();
    const huge = 'x'.repeat(400_000);
    const res = await worker.fetch(
      new Request('https://s/api/enrollment', {
        method: 'POST',
        headers: { cookie: await ownerCookie(e.db), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' },
        body: JSON.stringify({ pad: huge }),
      }),
      { ...e.env, ...OWNER_ENV }
    );
    expect(res.status).toBe(400);
  });

  it('refuses a member id outside the grammar the join path records', async () => {
    const e = sqliteEnv();
    const res = await worker.fetch(await asOwnerPost(e.db, '/api/enrollment', { memberId: `mem_${'x'.repeat(65)}` }), { ...e.env, ...OWNER_ENV });
    expect(res.status).toBe(400);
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
