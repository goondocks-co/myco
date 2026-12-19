import { issueRecoveryForget } from '../../../packages/myco-server/src/db/recovery/forget-commands.ts';
import { MemberWriteRefused } from '../../../packages/myco-server/src/auth/member-write-store.ts';
import { changeMembership } from '../../../packages/myco-server/src/db/identity/project-memberships.ts';
import { ensureMemberWrite } from '../../../packages/myco-server/src/auth/enrollment.ts';
import { mintWrite, NO_RUNTIME_CLAIMS } from '../../../packages/myco-server/src/auth/tokens.ts';
import { HARNESS_MEMBER_ID } from '../../../packages/myco-server/src/constants.ts';
import { HARNESS_AGENT_ID } from '../../../packages/myco-server/src/core/harness.ts';
import { ensureAgentWrite, NO_LIMITS, recordDispatch } from '../../../packages/myco-server/src/db/runs/claim.ts';
import { pauseSwitch } from '../../../packages/myco-server/src/core/embedding/switch-store.ts';
import type { PreparedStatement, RelationalStore } from '../../../packages/myco-server/src/core/adapters.ts';

const STOP_WRITE = /^UPDATE member_credentials SET revoked_at\s*=/i;

/** A change no route makes yet, made on the serving store by the test that needs it. */
export type Standing =
  | { change: 'remove'; memberId: string; projectId: string }
  | { change: 'bind'; tokenId: string; projectId: string }
  | { change: 'unbind'; tokenId: string }
  | { change: 'account'; memberId: string; githubId: string | null }
  | { change: 'pauseSwitch'; switchId: string }
  | { change: 'place' };

async function changeStanding(db: RelationalStore, standing: Standing): Promise<void> {
  const now = Date.now();
  switch (standing.change) {
    // Replaced by the route that removes a person from a Project, when that route lands.
    case 'remove': {
      const held = await db.prepare(`SELECT m.membership_revision AS revision, c.start_revision AS startRevision
        FROM members m JOIN project_memberships c ON c.member_id = m.id WHERE m.id = ?1 AND c.project_id = ?2`)
        .bind(standing.memberId, standing.projectId).first<{ revision: number; startRevision: number }>();
      if (held === null) throw new Error(`${standing.memberId} is not in ${standing.projectId}`);
      const owner = await db.prepare('SELECT member_id AS id FROM deployment_ownership').first<{ id: string | null }>();
      if (typeof owner?.id !== 'string') throw new Error('only a Deployment with an owner removes a person from a Project');
      await changeMembership(db, { via: 'remove', memberId: standing.memberId, projectId: standing.projectId, actorId: owner.id, now, ...held });
      return;
    }
    // Replaced by a sandbox sign-in, which makes a bound credential itself, when the sign-in lands.
    case 'bind':
      await db.prepare("UPDATE member_credentials SET rotates = 0, purpose = 'sandbox', bound_project_id = ?1, source_enrollment_id = 'parity-sandbox-' || id WHERE id = ?2")
        .bind(standing.projectId, standing.tokenId).run();
      return;
    // Replaced by the sign-in's own end, beside the one above.
    case 'unbind':
      await db.prepare('UPDATE member_credentials SET binding_ended_at = ?1 WHERE id = ?2').bind(now, standing.tokenId).run();
      return;
    // Stays: a Deployment whose administrators never signed in is one setup leaves, and none is left once a walk has people.
    case 'account':
      await db.prepare('UPDATE members SET github_id = ?1 WHERE id = ?2').bind(standing.githubId, standing.memberId).run();
      return;
    // Stays: only an update places the people of a Deployment that was set up before membership, and a walk begins after it.
    case 'place':
      await db.prepare("UPDATE project_membership_upgrade SET phase = 'complete', generation = generation + 1, completed_at = ?1, dismissed_at = NULL, dismissed_by = NULL WHERE id = 1").bind(now).run();
      return;
    // Stays: a model that stops answering pauses its switch, and a test cannot take the model away on both targets.
    case 'pauseSwitch':
      await pauseSwitch(db, standing.switchId, 'The model stopped answering.', now);
  }
}

/** Every row of every table the schema declares, written as text. An index's own tables follow from the rows they index. */
async function everyRow(db: RelationalStore): Promise<Record<string, string[]>> {
  const { results } = await db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all<{ name: string; sql: string | null }>();
  const virtual = results.filter(({ sql }) => /^CREATE VIRTUAL/i.test(sql ?? '')).map(({ name }) => name);
  const names = results.map(({ name }) => name).filter(name => !/^(sqlite_|_cf_|d1_)/.test(name) && !virtual.some(index => name === index || name.startsWith(`${index}_`)));
  const held: Record<string, string[]> = {};
  for (let at = 0; at < names.length; at += 40) {
    const page = names.slice(at, at + 40), rows = await db.batch(page.map(name => db.prepare(`SELECT * FROM "${name}"`)));
    page.forEach((name, index) => { held[name] = rows[index]!.results.map(row => JSON.stringify(row, (_, value) => value instanceof Uint8Array ? String(value) : value)).sort(); });
  }
  return held;
}

/** A run the Deployment dispatched to a runtime of its own, recorded as a dispatch records it, with the credential its launch would carry. */
async function dispatched(db: RelationalStore, { projectId, task }: { projectId: string; task: string }): Promise<{ runId: string; token: string }> {
  const now = Date.now(), runId = `run_${crypto.randomUUID()}`;
  const mint = await mintWrite(db, { memberId: HARNESS_MEMBER_ID, machineId: 'harness' }, now, null, NO_RUNTIME_CLAIMS, { rotates: false });
  const recorded = await recordDispatch(db, { projectId }, { id: runId, agentId: HARNESS_AGENT_ID, task, provider: 'ollama', model: null, runContext: null, dispatchedBy: mint.issued.tokenId, startedAt: now },
    { limits: NO_LIMITS, now, setup: [ensureMemberWrite(db, HARNESS_MEMBER_ID, now, 'member', 'harness runtime'), ensureAgentWrite(db, { id: HARNESS_AGENT_ID, name: HARNESS_AGENT_ID, provider: 'ollama', model: null, enabled: true }, now), mint.statement] });
  if (!recorded) throw new Error(`no ${task} run was recorded`);
  return { runId, token: mint.issued.token };
}

/**
 * A one-shot interleaving at the real credential UPDATE, after the HTTP route has resolved its actor: the actor is demoted
 * or revoked, a person's or a credential's standing changes, or with `fail` the matching write itself fails, as a store interrupted mid-operation does.
 */
export function stopRaceFixture() {
  let pendingMemberId: string | null = null;
  let fired = false;
  let write = STOP_WRITE;
  let revoke = false;
  let fail = false;
  let standing: Standing | undefined;
  let remainingMatches = 0;
  let serving: RelationalStore | undefined;

  const wrap = (db: RelationalStore): RelationalStore => {
    const originals = new WeakMap<PreparedStatement, { original: PreparedStatement; sql: string }>();
    const interleave = async (sql: string) => {
      if (pendingMemberId === null || !write.test(sql)) return;
      if (remainingMatches-- > 0) return;
      const memberId = pendingMemberId;
      pendingMemberId = null;
      fired = true;
      if (fail) throw new Error('parity interrupted write');
      if (standing !== undefined) return changeStanding(db, standing);
      await db.prepare(revoke ? 'UPDATE members SET revoked_at = 1 WHERE id = ?'
        : "UPDATE members SET role = 'member', role_revision = role_revision + 1 WHERE id = ? AND role = 'admin'")
        .bind(memberId).run();
    };
    const statement = (sql: string, original: PreparedStatement): PreparedStatement => {
      const wrapped: PreparedStatement = {
        bind: (...values) => statement(sql, original.bind(...values)),
        first: <T = Record<string, unknown>>() => original.first<T>(),
        all: <T = Record<string, unknown>>() => original.all<T>(),
        run: async () => { await interleave(sql); return original.run(); },
      };
      originals.set(wrapped, { original, sql });
      return wrapped;
    };
    const store: RelationalStore = {
      prepare: (sql) => statement(sql, db.prepare(sql)),
      batch: async (statements) => {
        const captured = statements.map(value => originals.get(value));
        for (const held of captured) if (held !== undefined) await interleave(held.sql);
        return db.batch(statements.map((value, index) => captured[index]?.original ?? value));
      },
    };
    serving = store;
    return store;
  };

  const endpoint = async (request: Request): Promise<Response | null> => {
    const path = new URL(request.url).pathname;
    if (path === '/__parity/worker-state' && request.method === 'GET' && serving !== undefined) {
      const tables = ['agent_runs', 'agent_run_attempts', 'agent_run_steps', 'member_credentials', 'runner_model_catalogs'];
      const results = await serving.batch(tables.map(table => serving!.prepare(`SELECT * FROM ${table} ORDER BY rowid`)));
      return Response.json(results.map(result => result.results));
    }
    if (path === '/__parity/live-write' && request.method === 'POST' && serving !== undefined) {
      const body = await request.json() as { memberId: string; operation: string; projectId: string };
      try {
        if (body.operation !== 'recovery') return new Response(null, { status: 400 });
        return Response.json({ id: await issueRecoveryForget(serving, body.memberId, Date.now(), null) });
      } catch (error) {
        if (error instanceof MemberWriteRefused) return Response.json({ error: 'not_admin' }, { status: 403 });
        throw error;
      }
    }
    if (path === '/__parity/standing' && request.method === 'POST' && serving !== undefined) {
      await changeStanding(serving, await request.json() as Standing);
      return Response.json({ changed: true });
    }
    // Stays: a write that was refused is shown to have stored nothing by every row the Deployment holds, which no route lists.
    if (path === '/__parity/rows' && request.method === 'GET' && serving !== undefined) return Response.json(await everyRow(serving));
    // Stays: a run the server hosts itself is handed its credential in a launch no client sees, so a test asks for a run nothing was launched for.
    if (path === '/__parity/dispatched' && request.method === 'POST' && serving !== undefined) return Response.json(await dispatched(serving, await request.json() as { projectId: string; task: string }));
    if (path === '/__parity/stop-race/arm' && request.method === 'POST') {
      const body = await request.json() as { memberId?: unknown; write?: string; revoke?: boolean; fail?: boolean; after?: number; standing?: Standing };
      if (typeof body.memberId !== 'string') return new Response(null, { status: 400 });
      pendingMemberId = body.memberId;
      fired = false;
      write = body.write === undefined ? STOP_WRITE : new RegExp(body.write, 'i');
      revoke = body.revoke === true;
      fail = body.fail === true;
      standing = body.standing;
      remainingMatches = body.after ?? 0;
      return Response.json({ armed: true });
    }
    if (path === '/__parity/stop-race/status' && request.method === 'GET') {
      return Response.json({ fired, armed: pendingMemberId !== null });
    }
    return null;
  };

  return { wrap, endpoint };
}
