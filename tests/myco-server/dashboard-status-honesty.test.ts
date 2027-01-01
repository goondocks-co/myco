import { jsonBody } from '../helpers/json-body.js';
import { recordProvisionedHarnessReport } from '@myco-server-worker/core/harness-health.js';
import { describe, expect, it } from 'bun:test';
import { readDeploymentStatus } from '@myco-server-worker/core/deployment-status.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import type { RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { sqliteEnv } from './helpers/fixtures';
import { PRINCIPAL, MEMBER_PRINCIPAL } from './helpers/owner';
import type { StatusResponse } from '../../packages/myco-server/ui/src/lib/wire';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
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
  }
});
