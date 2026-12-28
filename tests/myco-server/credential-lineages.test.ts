import { enterProjects } from './helpers/projects.js';
import { describe, expect, it } from 'bun:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import type { SessionOperation } from '@myco-server-worker/auth/operation-handler.js';
import { authorizeTool } from '@myco-server-worker/auth/mcp-authorization.js';
import { listMembers } from '@myco-server-worker/auth/members-admin.js';
import { commit } from '@myco-server-worker/db/index.js';
import { credentialRevokeWrite } from '@myco-server-worker/db/identity/credential-auth.js';
import { issueMemberToken } from './helpers/member-token.js';
import { handleMembers } from '@myco-server-worker/api/access.js';
import { HARNESS_MEMBER_ID, MEMBER_TOKEN_TTL_MS } from '@myco-server-worker/constants.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';
import { TOOL_REGISTRY } from '@myco-server-worker/mcp/registry.js';
import { asCaller } from './helpers/capture.js';
import { askedBy } from './helpers/owner.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { schemaD1Root, schemaSqlite } from './helpers/schema-template.js';
import { resetProjectionCatchup } from './helpers/projection-rebuild.js';

const NOW = 1_800_000_000_000;
const stores = ['native', 'D1'] as const;
const OWNER = 'mem_owner', ADA = 'mem_ada', LIN = 'mem_lin';

async function withStore<T>(target: typeof stores[number], body: (db: RelationalStore, d1?: ReturnType<Miniflare['getD1Database']> extends Promise<infer D> ? D : never) => Promise<T>): Promise<T> {
  if (target === 'native') {
    const native = schemaSqlite({ foreignKeys: false });
    try { const db = sqliteRelationalStore(native); await seedStore(db); return await body(db); } finally { native.close(); }
  }
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default { fetch() { return new Response(null); } }', compatibilityDate: '2026-07-01', d1Databases: ['DB'], resourcePersistencePath: await schemaD1Root() }));
  try { const d1 = await mf.getD1Database('DB'); const db = d1 as unknown as RelationalStore; await seedStore(db); return await body(db, d1); } finally { await mf.dispose(); }
}

async function seedStore(db: RelationalStore) {
  await db.prepare("INSERT OR REPLACE INTO schema_meta(key,value) VALUES('deployment_id','deployment')").run();
  await db.prepare("INSERT INTO projects(project_id,name,created_at) VALUES('proj_1','one',1)").run();
  await ensureMember(db, OWNER, 1, 'admin');
  await ensureMember(db, ADA, 2, 'member');
  await ensureMember(db, LIN, 3, 'member');
  for (const person of [ADA, LIN]) await enterProjects(db, person, 'proj_1');
}

/** What a head must say, recomputed from every credential row the slow way. */
async function expectHeadsExact(db: RelationalStore, label: string) {
  const { results: sources } = await db.prepare(`SELECT id,member_id,machine_id,lineage_root,lineage_started_at,predecessor_id,first_used_at,revoked_at,issued_at,expires_at FROM member_credentials WHERE member_id<>?`)
    .bind(HARNESS_MEMBER_ID).all<{ id: string; member_id: string; machine_id: string | null; lineage_root: string; lineage_started_at: number; predecessor_id: string | null; first_used_at: number | null; revoked_at: number | null; issued_at: number; expires_at: number }>();
  const roots = new Map<string, typeof sources>();
  for (const row of sources) roots.set(row.lineage_root, [...roots.get(row.lineage_root) ?? [], row]);
  const newest = (rows: typeof sources) => [...rows].sort((a, b) => b.issued_at - a.issued_at || (a.id < b.id ? 1 : -1))[0]?.id ?? null;
  const expected = [...roots.entries()].map(([root, rows]) => {
    const live = rows.filter(row => row.revoked_at === null);
    const banked = live.filter(row => row.predecessor_id !== null && row.first_used_at === null);
    return {
      lineage_root: root, member_id: rows[0]!.member_id, machine_id: rows[0]!.machine_id, started_at: rows[0]!.lineage_started_at,
      current_id: newest(live.filter(row => row.predecessor_id === null || row.first_used_at !== null)),
      banked_id: newest(banked), live_tokens: live.length, banked_tokens: banked.length,
      live_until: live.length === 0 ? 0 : Math.max(...live.map(row => row.expires_at)),
    };
  }).sort((a, b) => a.lineage_root < b.lineage_root ? -1 : 1);
  const { results: heads } = await db.prepare('SELECT lineage_root,member_id,machine_id,started_at,current_id,banked_id,live_tokens,banked_tokens,live_until FROM credential_lineages ORDER BY lineage_root').all();
  expect(heads, label).toEqual(expected);
}

const build = async (db: RelationalStore) => {
  for (let page = 0; page < 200; page += 1) {
    const { more, failures } = await catchUpProjections(db, { budget: { calls: 500, wallMs: 60_000 } });
    expect(failures).toBeUndefined();
    if (!more) return;
  }
  throw new Error('lineage heads did not finish building');
};

const countOf = async (db: RelationalStore, memberId: string, at = NOW) => (await listMembers(db, at)).rows.find(row => row.id === memberId)!;
const memberTool = (db: RelationalStore, tokenId: string, memberId: string, machineId = 'machine_1') =>
  asCaller({ db }, { kind: 'member', memberId, machineId, tokenId }, { projectId: 'proj_1', now: NOW });
const LIST = TOOL_REGISTRY.myco_spores.ops.list.authorization;
/** What one dashboard page answers a member, through the decision its route makes. */
const answer = (db: RelationalStore, page: SessionOperation, memberId: string, query: string, now = NOW) => askedBy(page, { db }, { now, memberId, query });

describe('credential lineage heads', () => {
  it('tells no viewer when another member\'s credential expires', async () => {
    await withStore('native', async db => {
      const token = await issueMemberToken(db, { memberId: OWNER, machineId: 'machine_1' }, NOW);
      await issueMemberToken(db, { memberId: ADA, machineId: 'machine_2' }, NOW + 7);
      const response = await answer(db, handleMembers, OWNER, '', NOW + 8);
      const text = await response.text();
      expect(text).not.toContain(String(token.expiresAt));
      expect(text).not.toContain(String(NOW + 7 + MEMBER_TOKEN_TTL_MS));
      expect(text).not.toContain('validUntil');
      expect((JSON.parse(text) as { members: { id: string; liveCredentials: number }[] }).members.find(member => member.id === OWNER)?.liveCredentials).toBe(1);
    });
  });

  it.each(stores)('says building until existing lineages are caught up, and never changes who is authorized on %s', async target => {
    await withStore(target, async db => {
      const live = await issueMemberToken(db, { memberId: ADA, machineId: 'machine_1' }, NOW);
      const ended = await issueMemberToken(db, { memberId: LIN, machineId: 'machine_2' }, NOW);
      await commit(db, credentialRevokeWrite({ token: ended.tokenId, actor: LIN, now: NOW }));
      await resetProjectionCatchup(db);

      const building = await countOf(db, ADA);
      expect(building.liveCredentials).toBeNull();
      expect(building.runtimeFreshness).toEqual({ state: 'building', asOf: NOW });
      await expect(authorizeTool(memberTool(db, live.tokenId, ADA), LIST, { op: 'list' }, 'myco_spores', 'list')).resolves.toMatchObject({ kind: 'authorized' });
      await expect(authorizeTool(memberTool(db, ended.tokenId, LIN, 'machine_2'), LIST, { op: 'list' }, 'myco_spores', 'list')).rejects.toMatchObject({ code: 'unknown_tool' });

      const during = await issueMemberToken(db, { memberId: ADA, machineId: 'machine_3' }, NOW + 1);
      await build(db);
      await expectHeadsExact(db, 'after catch-up');
      expect((await countOf(db, ADA, NOW + 2)).liveCredentials).toBe(2);
      await expect(authorizeTool(memberTool(db, during.tokenId, ADA, 'machine_3'), LIST, { op: 'list' }, 'myco_spores', 'list')).resolves.toMatchObject({ kind: 'authorized' });
    });
  }, 120_000);
});
