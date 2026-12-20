import worker from '@myco-server-worker/index.js';
import { servedAnswer } from '../../helpers/served-answer.js';
import { setCookie, signSession } from '@myco-server-worker/auth/owner/cookie.js';
import { deploymentIdentity } from '@myco-server-worker/auth/authorization.js';
import { authorizeHttp } from '@myco-server-worker/auth/http-authorization.js';
import type { SessionOperation } from '@myco-server-worker/auth/operation-handler.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { EMBEDDING_SELECTION_LEAVES } from '@myco-server-worker/core/embedding/policy.js';
import { QUICK_JOBS_CHOICE_LEAVES, settingsRevisions } from '@myco-server-worker/core/settings.js';

/** A session secret at the enforced minimum length, so the fixture exercises the real floor. */
export const SESSION_SECRET = 'test-session-secret-of-sufficient-length';
export const OWNER_ENV = { GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'csecret', SESSION_SECRET };

/** The GitHub account the seeded member `mem_machine_1` is linked to (`helpers/d1.ts`). */
export const LINKED_SUB = '583231';

export async function ownerCookie(db: RelationalStore, now = Date.now(), sub = LINKED_SUB): Promise<string> {
  const value = await signSession(SESSION_SECRET, { aud: await deploymentIdentity(db), sub, login: 'octocat', iat: now, exp: now + 60_000 });
  return setCookie(value, 60).split(';')[0];
}

/** The member every owner-route test acts as: the one the seeded account is linked to. Seeded rows carry the migration default, which is `admin`. */
export const PRINCIPAL = { id: 'mem_machine_1', label: 'machine_1', role: 'admin' as const };

/** A GitHub account for a member-role member, so a test can act as one and be refused what only an admin may do. */
export const MEMBER_SUB = '770001';

/** The member `MEMBER_SUB` acts as. */
export const MEMBER_PRINCIPAL = { id: 'mem_machine_2', label: 'machine_2', role: 'member' as const };

/** Link `MEMBER_SUB` to a member-role member on a migrated fixture. */
export function seedMemberRoleAccount(sqlite: { query(sql: string): { run(...args: unknown[]): unknown } }): void {
  sqlite.query(`UPDATE members SET github_id = ?, role = 'member' WHERE id = '${MEMBER_PRINCIPAL.id}'`).run(MEMBER_SUB);
  sqlite.query(`INSERT INTO project_membership_history(member_id,revision,project_id,kind,via,actor_id,at,start_revision)
    SELECT m.id, m.membership_revision + n, project_id, 'start', 'add', m.id, 1, m.membership_revision + n FROM members m,
      (SELECT project_id, row_number() OVER (ORDER BY project_id) AS n FROM projects WHERE project_id NOT IN (SELECT project_id FROM project_memberships WHERE member_id = ?1)) WHERE m.id = ?1`).run(MEMBER_PRINCIPAL.id);
  sqlite.query(`INSERT INTO project_memberships(member_id,project_id,added_by,added_at,via,start_revision)
    SELECT member_id, project_id, actor_id, at, via, revision FROM project_membership_history h WHERE member_id = ?1 AND NOT EXISTS (SELECT 1 FROM project_memberships c WHERE c.member_id = h.member_id AND c.project_id = h.project_id)`).run(MEMBER_PRINCIPAL.id);
  sqlite.query('UPDATE members SET membership_revision = (SELECT MAX(revision) FROM project_membership_history WHERE member_id = members.id) WHERE id = ? AND EXISTS (SELECT 1 FROM projects)').run(MEMBER_PRINCIPAL.id);
}

/**
 * The revision a settings editor read before this write, as the If-Match a settings route requires: read now, so a
 * test sets its own `if-match` afterwards to act as a stale or malformed editor, and deletes the header to act as a
 * caller that sends none.
 */
export async function settingsRevisionHeaders(db: RelationalStore, path: string, body?: unknown): Promise<Record<string, string>> {
  const project = (body as { project_id?: unknown } | undefined)?.project_id;
  const leaf = /^\/api\/settings\/([^/?]+)/.exec(path)?.[1];
  if (leaf !== undefined) {
    const revisions = await settingsRevisions(db, typeof project === 'string' ? project : '');
    return { 'if-match': String(revisions[decodeURIComponent(leaf)] ?? 0) };
  }
  if (path === '/api/embedding' || path === '/api/quick-jobs/answerer') {
    const revisions = await settingsRevisions(db);
    return { 'if-match': JSON.stringify(Object.fromEntries((path === '/api/embedding' ? EMBEDDING_SELECTION_LEAVES : QUICK_JOBS_CHOICE_LEAVES).map(name => [name, revisions[name] ?? 0]))) };
  }
  if (path === '/api/titling-backfill') return { 'if-match': String((await settingsRevisions(db))['agent.tasks'] ?? 0) };
  const capability = /^\/api\/projects\/([^/]+)\/capabilities\/([^/?]+)/.exec(path);
  if (capability !== null) return { 'if-match': String((await settingsRevisions(db, `capability:${decodeURIComponent(capability[1]!)}`))[decodeURIComponent(capability[2]!)] ?? 0) };
  return {};
}

/** An authenticated owner GET. */
export const asOwner = async (db: RelationalStore, path: string, sub?: string): Promise<Request> =>
  new Request(`https://s${path}`, { headers: { cookie: await ownerCookie(db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4' } });

export const ownerGet = (db: RelationalStore, env: Parameters<typeof worker.fetch>[1]) => async (path: string, sub?: string) => {
  const res = await worker.fetch(await asOwner(db, path, sub), env), body = await res.json() as Record<string, any>;
  return { status: res.status, body: res.ok ? servedAnswer({ path }, body) : body };
};

/** An authenticated owner PATCH, same-origin so the CSRF check admits it. */
export const asOwnerPatch = async (db: RelationalStore, path: string, body?: unknown): Promise<Request> =>
  new Request(`https://s${path}`, {
    method: 'PATCH',
    headers: { cookie: await ownerCookie(db), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json', ...await settingsRevisionHeaders(db, path, body) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** An authenticated owner PUT, same-origin so the CSRF check admits it. */
export const asOwnerPut = async (db: RelationalStore, path: string, body?: unknown): Promise<Request> =>
  new Request(`https://s${path}`, {
    method: 'PUT',
    headers: { cookie: await ownerCookie(db), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json', ...await settingsRevisionHeaders(db, path, body) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** An authenticated owner POST, same-origin so the CSRF check admits it. */
export const asOwnerPost = async (db: RelationalStore, path: string, body?: unknown): Promise<Request> =>
  new Request(`https://s${path}`, {
    method: 'POST',
    headers: { cookie: await ownerCookie(db), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json', ...await settingsRevisionHeaders(db, path, body) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** What a dashboard operation answers a member who is admitted to it, over an environment no server was started with. */
export async function askedBy(operation: SessionOperation, environment: object, { now, memberId = PRINCIPAL.id, tokenId, params = {}, query = '', body = {} }: { now: number; memberId?: string; tokenId?: string; params?: Record<string, string>; query?: string; body?: Record<string, unknown> }): Promise<Response> {
  const env = environment as Parameters<typeof authorizeHttp>[0] & object;
  const searchParams = new URLSearchParams(query);
  const decision = await authorizeHttp(env, operation.declaration, { kind: 'member', memberId, tokenId }, { params, query: searchParams, body }, now);
  if (decision.kind === 'refused') throw new Error(decision.code);
  return operation.invoke(decision, { env, now, origin: 'https://s', params, searchParams, body, form: 'object' }, () => now);
}
