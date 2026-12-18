import { jsonBody } from '../helpers/json-body.js';
import { recordProvisionedHarnessReport } from '@myco-server-worker/core/harness-health.js';
import { describe, expect, it } from 'bun:test';
import { readDeploymentStatus } from '@myco-server-worker/core/deployment-status.js';
import { handleTaskDescriptions } from '@myco-server-worker/api/task-descriptions.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import type { RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { sqliteEnv } from './helpers/fixtures';
import { PRINCIPAL, MEMBER_PRINCIPAL, seedMemberRoleAccount } from './helpers/owner';
import type { StatusResponse } from '../../packages/myco-server/ui/src/lib/api';
import type { TaskDescription } from '@myco-server-worker/read/task-descriptions.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { authorizeOperation } from '@myco-server-worker/auth/authorization.js';
import { counting, failingAt } from './helpers/store-faults.js';

const viewer = (role: 'admin' | 'member' = 'admin') =>
  ({ memberId: (role === 'admin' ? PRINCIPAL : MEMBER_PRINCIPAL).id, admin: role === 'admin', admitted: { kind: 'unrestricted' } as const, now: Date.now() });
/** What a member's Status may say it could not read. */
const MEMBER_FACTS = ['schema', 'projects', 'capture', 'installedAgents'];
const statusOf = async <T = StatusResponse>(env: ServerEnv, who = viewer()) => jsonBody<T>(Response.json(await readDeploymentStatus(env, who)));

describe('dashboard status and scope honesty on both store adapters', () => {
  for (const target of ['native', 'hosted-contract'] as const) {
    it(`finding 6: ${target} keeps every fact a failed read does not name, wherever one read fails`, async () => {
      const f = sqliteEnv();
      try {
        const inner = target === 'native' ? sqliteRelationalStore(f.sqlite) : f.db;
        const read = (db: RelationalStore) => statusOf({ ...f.serverEnv, db });
        const healthy = await read(inner);
        expect(healthy.unavailable).toEqual([]);
        const counter = counting(inner);
        await read(counter.store);
        expect(counter.calls()).toBeGreaterThan(4);
        const named = new Set<string>();
        for (let at = 1; at <= counter.calls(); at++) {
          const body = await read(failingAt(inner, at, 'before').store);
          const unavailable = body.unavailable ?? [];
          for (const fact of unavailable) named.add(fact);
          const kept = (fact: string) => !unavailable.includes(fact);
          if (kept('schema')) expect({ at, schema: body.schema }).toEqual({ at, schema: { expected: SERVER_SCHEMA_VERSION, found: SERVER_SCHEMA_VERSION, matches: true } });
          if (kept('projects')) expect({ at, projects: body.projects }).toEqual({ at, projects: healthy.projects });
          if (kept('transcriptBacklog')) expect({ at, backlog: body.transcriptBacklog }).toEqual({ at, backlog: healthy.transcriptBacklog });
          if (kept('workers')) expect({ at, workers: body.workers?.available }).toEqual({ at, workers: true });
          if (kept('capture')) expect({ at, capture: body.capture }).toEqual({ at, capture: healthy.capture });
        }
        expect([...named]).toEqual(expect.arrayContaining(['schema', 'transcriptBacklog', 'projects', 'workers', 'capture']));
      } finally { f.sqlite.close(); }
    });
    it(`finding 7: ${target} member all-project read evaluates mixed switches and excludes archived projects`, async () => {
      const f = sqliteEnv();
      try {
        const db = target === 'native' ? sqliteRelationalStore(f.sqlite) : f.db;
        seedMemberRoleAccount(f.sqlite);
        f.sqlite.run(`INSERT INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', 'canopy', 0, 0, 'test'), ('proj_2', 'canopy', 1, 0, 'test')`);
        const read = async () => {
          const now = Date.now(), searchParams = new URLSearchParams();
          const decision = await authorizeOperation(db, handleTaskDescriptions.declaration, { kind: 'member', memberId: MEMBER_PRINCIPAL.id }, { query: searchParams }, now);
          if (decision.kind !== 'authorized') throw new Error(decision.code);
          const response = await handleTaskDescriptions.invoke(decision, { env: f.serverEnv, now, origin: 'https://s', params: {}, searchParams, body: {}, form: 'text' }, () => now);
          expect(response.status).toBe(200);
          const data = await response.json() as { tasks: TaskDescription[] };
          const map = data.tasks.find((task) => task.task === 'canopy-map');
          if (map === undefined) throw new Error('Missing code map description');
          return map;
        };
        expect((await read()).availabilityNote).toBe('Switched off for 1 of 2 selected projects');
        f.sqlite.run(`UPDATE projects SET archived_at = 1 WHERE project_id = 'proj_1'`);
        expect((await read()).availabilityNote).toBeNull();
      } finally { f.sqlite.close(); }
    });
    it(`finding 6: ${target} never widens a member's machine scope or names an administrator's fact, wherever one read fails`, async () => {
      const f = sqliteEnv();
      try {
        const inner = target === 'native' ? sqliteRelationalStore(f.sqlite) : f.db;
        const read = (db: RelationalStore) => statusOf({ ...f.serverEnv, db }, viewer('member'));
        const healthy = await read(inner);
        expect(['budget', 'learning', 'documents', 'workers', 'transcriptBacklog', 'findings'].filter(fact => fact in healthy)).toEqual([]);
        const counter = counting(inner);
        await read(counter.store);
        for (let at = 1; at <= counter.calls(); at++) {
          const body = await read(failingAt(inner, at, 'before').store);
          const unavailable = body.unavailable ?? [];
          expect({ at, facts: Object.keys(body).sort(), unavailable: unavailable.filter(fact => !MEMBER_FACTS.includes(fact)) }).toEqual({ at, facts: Object.keys(healthy).sort(), unavailable: [] });
          expect({ at, schema: body.schema.matches }).toEqual({ at, schema: !unavailable.includes('schema') });
          expect({ at, capture: body.capture, harnesses: body.harnesses }).toEqual({
            at, capture: unavailable.includes('capture') ? [] : healthy.capture, harnesses: unavailable.includes('installedAgents') ? [] : healthy.harnesses,
          });
        }
      } finally { f.sqlite.close(); }
    });
    it(`${target} reveals held tools' address only to the machine owner, including admin views`, async () => {
      const f = sqliteEnv();
      try {
        const db = target === 'native' ? sqliteRelationalStore(f.sqlite) : f.db;
        const owner = viewer('member');
        const admin = viewer();
        f.sqlite.run("INSERT INTO machine_claims (machine_id, member_id, claimed_at, label) VALUES ('held-machine', ?, ?, 'Personal laptop')", [owner.memberId, owner.now]);
        await recordProvisionedHarnessReport(db, 'held-machine', { harnesses: [{ id: 'claude-code', provisioned: true, state: 'held_elsewhere', toolsDeployment: 'https://personal.example' }] }, owner.now);
        const own = await statusOf({ ...f.serverEnv, db }, owner);
        expect(own.harnesses).toContainEqual(expect.objectContaining({ machineId: 'held-machine', toolsDeployment: 'https://personal.example' }));
        const other = await statusOf({ ...f.serverEnv, db }, admin);
        expect(other.harnesses).toContainEqual(expect.objectContaining({ machineId: 'held-machine', state: 'held_elsewhere' }));
        expect(other.harnesses?.find(row => row.machineId === 'held-machine')?.toolsDeployment).toBeUndefined();
        expect(JSON.stringify(other)).not.toContain('personal.example');
        const counter = counting(db);
        await statusOf({ ...f.serverEnv, db: counter.store }, admin);
        for (let at = 1; at <= counter.calls(); at++) {
          const unread = await statusOf({ ...f.serverEnv, db: failingAt(db, at, 'before').store }, admin);
          expect({ at, revealed: JSON.stringify(unread).includes('personal.example') }).toEqual({ at, revealed: false });
        }
      } finally { f.sqlite.close(); }
    });
    it(`finding 9: ${target} returns the final receipt timestamp of an ended session`, async () => {
      const f = sqliteEnv();
      try {
        const db = target === 'native' ? sqliteRelationalStore(f.sqlite) : f.db;
        const ctx = viewer();
        const receivedAt = ctx.now - 14 * 60_000;
        f.sqlite.run(`INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES ('ended-machine', ?, ?)`, [ctx.memberId, receivedAt]);
        f.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, ended_at, agent)
          VALUES ('proj_1', 'ended-session', 'ended-machine', 'tok', ?, ?, ?, 'codex')`, [receivedAt, receivedAt, receivedAt]);
        const body = await statusOf({ ...f.serverEnv, db }, ctx);
        expect(body.capture?.find((row) => row.machineId === 'ended-machine')).toMatchObject({ lastEventAt: receivedAt, agent: 'codex', projectId: 'proj_1' });
        expect(body.unavailable).not.toContain('capture');
      } finally { f.sqlite.close(); }
    });
  }
});

it('reports readable storage and identifies worker and learning query failures without exposing their text', async () => {
  const f = sqliteEnv();
  try {
    const db: RelationalStore = { ...f.db, prepare: query => {
      if (query.includes('FROM deployment_settings') || query.includes('FROM learning_project_counts')) throw new Error('D1_ERROR: no such table: private-settings-detail');
      return f.db.prepare(query);
    } };
    const body = await statusOf<StatusResponse & { readFailures: Record<string, { read_failure: string }> }>({ ...f.serverEnv, db });
    expect(body.database).toEqual({ readable: true });
    expect(body.schema.matches).toBe(true);
    expect(body.unavailable).toEqual(expect.arrayContaining(['workers', 'learning']));
    expect(body.readFailures.workers).toMatchObject({ read_failure: 'query_invalid' });
    expect(body.readFailures.learning).toMatchObject({ read_failure: 'query_invalid' });
    expect(body.workers?.available).toBe(false);
    expect(body.learning).toBeNull();
    expect(JSON.stringify(body)).not.toContain('private-settings-detail');
  } finally { f.sqlite.close(); }
});
