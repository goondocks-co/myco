import { afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from '../../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type DeploymentTarget } from '@goondocks/myco-shared/settings-contract';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { seededSqlite } from '../../myco-server/helpers/d1.js';
import { indexFixture } from '../../myco-server/helpers/vector-index.js';
import { insertFixtureEvents, sqliteEnv } from '../../myco-server/helpers/fixtures.js';
import { OWNER_ENV, seedMemberRoleAccount } from '../../myco-server/helpers/owner.js';
import type { Database } from 'bun:sqlite';

const NOW = Date.now();
const ORIGIN = 'https://s';
const WRAP = btoa('w'.repeat(32));

const temporary: string[] = [];
afterAll(() => { for (const dir of temporary) rmSync(dir, { recursive: true, force: true }); });
const scratch = (): string => { const dir = mkdtempSync(path.join(tmpdir(), 'myco-settings-contract-')); temporary.push(dir); return dir; };

/** One Deployment on one target: its environment, its store, and its own request handler. */
interface Rig {
  target: DeploymentTarget;
  env: ServerEnv;
  sqlite: Database;
  fetch(request: Request): Promise<Response>;
  /** Every release request the recovery producer receives. */
  prunes: unknown[];
}

/** The fake Workers AI binding: every model answers one vector. */
const workersAi = { run: async () => ({ data: [[1, 0]] }) };

function hosted(): { sqlite: Database; env: ServerEnv } {
  const e = sqliteEnv();
  return { sqlite: e.sqlite, env: serverEnvFromBindings({ ...e.env, ...OWNER_ENV, SECRET_WRAP_KEY: { get: async () => WRAP }, AI: workersAi, VECTORIZE: indexFixture() }, e.deferred) };
}

function selfHosted(): { sqlite: Database; env: ServerEnv } {
  const sqlite = seededSqlite();
  return { sqlite, env: serverEnvFromBunConfig({ sqlite, blobDir: path.join(scratch(), 'blobs'), ...OWNER_ENV, SECRET_WRAP_KEY: WRAP }) };
}

function rigFor(target: DeploymentTarget): Rig {
  const prunes: unknown[] = [];
  const recovery = {
    admission: { ready: true }, status: async () => ({ attempt: null, stage: 'idle', form: 'artifact', startedAt: null, recoverable: false, staged: null, export: null }),
    pendingStagingPrunes: async () => 0,
    pruneStagings: async (request: unknown) => { prunes.push(request); return { releasedFiles: 0, releasedStagings: 0, pending: 0, refused: null }; },
  };
  const { sqlite, env: base } = target === 'cloudflare' ? hosted() : selfHosted();
  const env = { ...base, origin: ORIGIN, recovery, harnessLaunch: async () => {} } as unknown as ServerEnv;
  const server = createServer({ now: () => Date.now(), sourceOf: () => '1.2.3.4', fetchImpl: fetch });
  env.completionProvider = async () => null;
  const rig: Rig = { target, env, sqlite, prunes, fetch: (request) => server.handleRequest(request, env) };
  seedWorld(rig);
  return rig;
}

/** What every behavior case drives against: an active project with work to do, an embedding backlog and a release-tracked repository. */
function seedWorld(r: Rig): void {
  const q = (sql: string, ...args: unknown[]) => r.sqlite.query(sql).run(...(args as never[]));
  q(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'agent', 'built-in', 1, ?)`, NOW);
  q(`INSERT INTO spores (project_id, id, agent_id, content, observation_type, created_at) VALUES ('proj_1', 'spore_1', 'myco-agent', 'project architecture', 'decision', ?)`, NOW);
  for (const capability of ['vault_evolution', 'cortex', 'canopy']) {
    q(`INSERT OR REPLACE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', ?, 1, 0, 'test')`, capability);
  }
  const at = NOW - 3_600_000;
  q(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, ended_at) VALUES ('proj_1', 's_clock', 'machine_1', 'tok_1', ?, ?, 'claude-code', ?)`, at, at, at);
  insertFixtureEvents(r.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'s_clock' AS session_id,'p_clock' AS prompt_id,'e_clock' AS event_id,'scheduled extraction input' AS text,'user' AS origin,'h_clock' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at,0 AS processed)`, [at, at, at]);
  seedMemberRoleAccount(r.sqlite);
}

const json = async (response: Response): Promise<Record<string, unknown>> => response.json() as Promise<Record<string, unknown>>;

export { NOW, ORIGIN, scratch, rigFor, json };
