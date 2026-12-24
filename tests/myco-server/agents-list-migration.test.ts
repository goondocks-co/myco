import { describe, expect, it } from 'bun:test';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { NEXT_AGENTS_LIST } from '@myco-server-worker/db/schema-vNEXT-agents-list.js';
import { applySchemaSteps } from './helpers/migrate.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { schemaSqlite } from './helpers/schema-image.js';

interface Saved {
  settings?: Record<string, unknown>;
  /** Each runner's payer choices and the agents it offers, by id. */
  runners: Record<string, { choices?: Record<string, unknown>; offers?: string[] }>;
  secrets?: string[];
}

/** Each list after the move, as `agent: login` in order; the server's under the empty id. */
async function moved(db: RelationalStore, saved: Saved) {
  for (const [leaf, value] of Object.entries(saved.settings ?? {})) await db.prepare("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES(?,?,1,'owner')").bind(leaf, JSON.stringify(value)).run();
  for (const name of saved.secrets ?? []) await db.prepare("INSERT INTO deployment_secrets(name,ciphertext,iv,key_version,updated_at,updated_by) VALUES(?,'sealed','iv',1,5,'owner')").bind(name).run();
  let created = 1;
  for (const [id, { choices = {}, offers }] of Object.entries(saved.runners)) {
    await db.prepare('INSERT INTO runners(id,name,created_at,credential_choices) VALUES(?,?,?,?)').bind(id, id, created++, JSON.stringify(choices)).run();
    if (offers !== undefined) await db.prepare("INSERT INTO runner_contacts(runner_id,offers,capabilities,last_seen_at,updated_at) VALUES(?,?,'[]',1,1)")
      .bind(id, JSON.stringify(offers.map(agent => ({ id: agent, authenticated: true })))).run();
  }
  await applySchemaSteps(db);
  const lists: Record<string, string[]> = {};
  for (const { runner_id } of (await db.prepare('SELECT runner_id FROM work_lists').all<{ runner_id: string }>()).results) lists[runner_id] = [];
  for (const row of (await db.prepare('SELECT runner_id,agent,login_id FROM work_entries ORDER BY runner_id,position').all<{ runner_id: string; agent: string; login_id: string }>()).results) lists[row.runner_id]!.push(`${row.agent}: ${row.login_id}`);
  return lists;
}

/** On SQLite alone: the shared D1 template applies the same step to a D1. */
async function check(saved: Saved, after: (lists: Record<string, string[]>, db: RelationalStore) => Promise<void> | void) {
  const sqlite = schemaSqlite({ through: NEXT_AGENTS_LIST - 1 });
  const db = sqliteRelationalStore(sqlite);
  try { await after(await moved(db, saved), db); } finally { sqlite.close(); }
}

describe('moving the saved agents to one ordered list', () => {
  it('gives the work server Claude, then Codex, each on the laptop’s own sign-in', () => check({
    settings: { 'worker.harness': 'claude-code', 'worker.harness_fallback': ['codex'] }, runners: { rn_laptop: { offers: ['claude-code', 'codex'] } },
  }, lists => expect(lists).toEqual({ '': ['claude-code: lg_own_claude-code', 'codex: lg_own_codex'] })), 30_000);

  it('gives the personal server the stored Claude key, then each sign-in on its runner', () => check({
    settings: { 'worker.harness': 'claude-code', 'worker.harness_fallback': ['codex', 'opencode'], 'agent.reasoning_map.opencode.low': 'openrouter/qwen/qwen3',
      'agent.effort_map.codex.high': 'xhigh', 'agent.reasoning_map.antigravity.low': 'kept' },
    runners: { rn_mini: { choices: { 'claude-code': 'stored-first' }, offers: ['claude-code', 'codex', 'opencode'] } }, secrets: ['anthropic', 'openai'],
  }, async (lists, db) => {
    expect(lists).toEqual({ '': ['claude-code: lg_anthropic', 'claude-code: lg_own_claude-code', 'codex: lg_own_codex', 'opencode: lg_own_opencode'] });
    // Every saved model and effort goes with its agent, on the list or not, and a sealed key keeps the name its seal depends on.
    expect((await db.prepare("SELECT agent,json_extract(models,'$.low') AS low,json_extract(efforts,'$.high') AS high FROM work_entries WHERE agent<>'claude-code' ORDER BY agent").all()).results)
      .toEqual([{ agent: 'codex', low: null, high: 'xhigh' }, { agent: 'opencode', low: 'openrouter/qwen/qwen3', high: null }]);
    expect((await db.prepare("SELECT json_extract(models,'$.low') AS low FROM agent_models WHERE agent='antigravity'").first())).toEqual({ low: 'kept' });
    expect((await db.prepare('SELECT id,sealed_name FROM logins WHERE sealed_name IS NOT NULL ORDER BY id').all()).results)
      .toEqual([{ id: 'lg_anthropic', sealed_name: 'anthropic' }, { id: 'lg_openai', sealed_name: 'openai' }]);
    expect((await db.prepare("SELECT leaf FROM deployment_settings WHERE leaf LIKE 'worker.%' OR leaf LIKE 'agent.%_map.%'").all()).results).toEqual([]);
  }), 30_000);

  it('gives a runner whose choices differ a list of its own, and turns a choice nobody can read into an entry that asks', () => check({
    settings: { 'worker.harness': 'claude-code', 'worker.harness_fallback': ['codex'] },
    runners: { rn_a: {}, rn_b: { choices: { 'claude-code': 'stored', codex: 'sideways' } }, rn_c: {} },
  }, async (lists, db) => {
    expect(lists).toEqual({ '': ['claude-code: lg_own_claude-code', 'codex: lg_own_codex'], rn_b: ['claude-code: lg_anthropic', 'codex: lg_unread_codex'] });
    expect((await db.prepare("SELECT COUNT(*) AS n FROM logins l JOIN deployment_secrets s ON s.name=l.sealed_name WHERE l.id IN ('lg_anthropic','lg_unread_codex')").first())).toEqual({ n: 0 });
  }), 30_000);

  it('gives a server that named no agent what its runners offer, in the order they offer it', () => check({
    runners: { rn_a: { offers: ['claude-code', 'codex'] } },
  }, async (lists, db) => {
    expect(lists).toEqual({ '': ['claude-code: lg_own_claude-code', 'codex: lg_own_codex'] });
    expect(await db.prepare("SELECT chosen FROM work_lists WHERE runner_id=''").first()).toEqual({ chosen: 0 });
  }), 30_000);
});
