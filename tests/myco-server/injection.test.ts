import { pruneExpiredReservations } from '@myco-server-worker/db/context/reservations.js';
import { discardContextReceipt } from '@myco-server-worker/db/context/discard.js';
import { CONTEXT_RESERVATION_MS } from '@myco-server-worker/db/context/served-items.js';
/**
 * Prompt injection: the gates in order, the pool, the two rules the record's
 * primary key holds, and the reads over it.
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { seededSqlite } from './helpers/d1.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import {
  AGENT_LINE_MAX_CHARS, CURATE_LINE, estimateTokens, INJECTION_BUDGET_TOKENS, INJECTION_MIN_ITEMS, INJECTION_TARGET_ITEMS,
  injectionLeaves,
  itemsWithinBudget, MAX_LINE_TOKENS, MIN_PROMPT_CHARS, previewPromptItems, renderInjectionContext, selectSporesForPrompt,
  type InjectionItem, type InjectionLeaves,
} from '@myco-server-worker/core/injection.js';
import { sessionWriteAdmission } from '@myco-server-worker/ingest/projections.js';
import { type SporeInsert } from '@myco-server-worker/core/spores.js';
import { insertSpore } from '@myco-server-worker/db/spores/records.js';

import { OBSERVATION_TYPES } from '@goondocks/myco-shared/member-protocol';
import type { PreparedStatement, RelationalStore } from '@myco-server-worker/core/adapters.js';
import { inheritStoreContext } from '@myco-server-worker/core/adapters.js';
import type { ProjectKey } from '@myco-server-worker/read/scope.js';
import { semanticRecall } from './helpers/semantic-recall.js';
import { receiptPlans } from '@myco-server-worker/db/context/served-plans.js';
import { writePlanDecision } from '@myco-server-worker/db/plans/resolution.js';
import { cosineSimilarity } from '@myco-server-worker/core/embedding/vectors.js';
import { catchUpPhase, catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';
import { BACKUP_FORMAT, deploymentId } from '@myco-server-worker/core/backup.js';
import { restoreArtifact } from './helpers/restore-artifact.js';
import { turnOnGatedCapabilities } from './helpers/fixtures.js';
import { handleCortexPromptPreview } from '@myco-server-worker/mcp/tools/cortex.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { SPORE_MIN_CALIBRATION } from '@goondocks/myco-shared/relevance';
/** The admission a write by this rig's machine carries; a session no machine holds yet is writable. */
const admit = (projectId: string, sessionId: string) => sessionWriteAdmission({ projectId, machineId: 'machine_1' }, sessionId);

const SCOPE: ProjectKey = { projectId: 'proj_one' };
const OTHER: ProjectKey = { projectId: 'proj_two' };
const AGENT = 'agent_1';
const NOW = 1_700_000_000_000;
const SESSION = 'sess_1';
const PROMPT = 'what did we decide about the selector';

const ON: InjectionLeaves = { enabled: true, maxPerPrompt: 3 };

function store(): { db: RelationalStore; sqlite: Database } {
  const sqlite = seededSqlite();
  for (const p of [SCOPE.projectId, OTHER.projectId]) {
    sqlite.query(`INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)`).run(p, p, NOW);
  }
  sqlite.query(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES (?, 'a', 'built-in', 1, ?)`).run(AGENT, NOW);
  return { db: sqliteRelationalStore(sqlite), sqlite };
}

const spore = (id: string, over: Partial<SporeInsert> = {}): SporeInsert => ({
  id, agentId: AGENT, sessionId: null, observationType: 'gotcha',
  content: `content of ${id}`, context: null, filePath: null, tags: null,
  contentHash: null, properties: null, author: null, createdAt: NOW, ...over,
});

const select = (db: RelationalStore, over: Partial<{ leaves: InjectionLeaves; capabilityOn: boolean; scope: ProjectKey; promptId: string; promptHash: string; prompt: string; sessionId: string; now: number }> = {}) =>
  selectSporesForPrompt(db, over.scope ?? SCOPE, over.leaves ?? ON, over.capabilityOn ?? true, {
    sessionId: over.sessionId ?? SESSION,
    admission: admit((over.scope ?? SCOPE).projectId, over.sessionId ?? SESSION),
    promptId: over.promptId ?? 'p1',
    promptHash: over.promptHash ?? 'hash_1',
    prompt: over.prompt ?? PROMPT,
    now: over.now ?? NOW,
  }, semanticRecall(db, over.scope ?? SCOPE));

const rows = (sqlite: Database) => sqlite.query(`SELECT project_id, session_id, prompt_id, prompt_hash, spore_ids, plan_ids, created_at FROM spore_injections`).all() as Record<string, string | number>[];

describe('injection leaves', () => {
  it('defaults an unwritten leaf and clamps the cap to 0..10', () => {
    expect(injectionLeaves({})).toEqual({ enabled: true, maxPerPrompt: 7 });
    expect(injectionLeaves({ 'cortex.spores.inject_on_prompt_submit': false })).toEqual({ enabled: false, maxPerPrompt: 7 });
    expect(injectionLeaves({ 'cortex.spores.max_per_prompt': 0 }).maxPerPrompt).toBe(0);
    expect(injectionLeaves({ 'cortex.spores.max_per_prompt': 40 }).maxPerPrompt).toBe(10);
    expect(injectionLeaves({ 'cortex.spores.max_per_prompt': -3 }).maxPerPrompt).toBe(0);
    expect(injectionLeaves({ 'cortex.spores.max_per_prompt': 'four' }).maxPerPrompt).toBe(7);
  });
});

describe('the gates, in order', () => {
  it('names each gate it closes and writes no record when one closes', async () => {
    const { db, sqlite } = store();
    await insertSpore(db, SCOPE, spore('sp1'));

    expect((await select(db, { capabilityOn: false })).skipped).toBe('capability');
    expect((await select(db, { leaves: { enabled: false, maxPerPrompt: 3 } })).skipped).toBe('disabled');
    expect((await select(db, { prompt: 'x'.repeat(MIN_PROMPT_CHARS - 1) })).skipped).toBe('short_prompt');
    expect((await select(db, { leaves: { enabled: true, maxPerPrompt: 0 } })).skipped).toBe('zero_max');
    expect(rows(sqlite)).toEqual([]);
  });

  it('closes the earlier gate of every adjacent pair, so a swapped order is a failure rather than a silent re-labelling', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('sp1'));
    const short = 'x'.repeat(MIN_PROMPT_CHARS - 1);

    // Capability off and the leaf off: the Project is told it is not admitted.
    expect((await select(db, { capabilityOn: false, leaves: { enabled: false, maxPerPrompt: 3 } })).skipped).toBe('capability');
    // The leaf off and the prompt short: the Deployment's switch answers.
    expect((await select(db, { leaves: { enabled: false, maxPerPrompt: 3 }, prompt: short })).skipped).toBe('disabled');
    // The prompt short and the cap zero: the prompt answers.
    expect((await select(db, { leaves: { enabled: true, maxPerPrompt: 0 }, prompt: short })).skipped).toBe('short_prompt');
    // The cap zero and no spore to serve: the cap answers, and the pool is never read.
    const bare = store();
    expect((await select(bare.db, { leaves: { enabled: true, maxPerPrompt: 0 } })).skipped).toBe('zero_max');
  });

  it('answers the shut gate with no spores and no rendered context', async () => {
    const { db } = store();
    const shut = await select(db, { capabilityOn: false, leaves: { enabled: false, maxPerPrompt: 0 }, prompt: 'hi' });
    expect([shut.skipped, shut.items, shut.context]).toEqual(['capability', [], '']);
  });

  it('scores candidates and keeps none: the hook answers `empty` with no record, and a preview names those nearest the cut and why', async () => {
    const { db, sqlite } = store();
    await insertSpore(db, SCOPE, spore('sp1', { agentLine: 'When the selector changes, recalibrate.' }));
    const semantic = await semanticRecall(db, SCOPE)();
    // Every candidate as distant from the prompt as from everything else: scored, and none admitted.
    const weak = { ...semantic, vectors: { ...semantic.vectors, query: async (...args: Parameters<typeof semantic.vectors.query>) => (await semantic.vectors.query(...args)).map(hit => ({ ...hit, score: 0.1 })) } };
    const hook = await selectSporesForPrompt(db, SCOPE, ON, true, { sessionId: SESSION, admission: admit(SCOPE.projectId, SESSION), promptId: 'p1', promptHash: 'hash_1', prompt: PROMPT, now: NOW }, async () => weak);
    expect([hook.skipped, hook.items, hook.context, hook.receiptId, rows(sqlite)]).toEqual(['empty', [], '', undefined, []]);
    const preview = await previewPromptItems(db, SCOPE, ON, true, { prompt: PROMPT, now: NOW }, async () => weak);
    expect([preview.skipped, preview.attached, preview.leftOut.length > 0, preview.leftOut.every(item => item.reason === 'close_to_everything'), preview.cut?.probability]).toEqual(['empty', [], true, true, 0.5]);
  });

  it('previews a lone matching spore as too few calibrated, naming the count and the minimum', async () => {
    const { db, sqlite } = store();
    turnOnGatedCapabilities(sqlite, [SCOPE.projectId]);
    await insertSpore(db, SCOPE, spore('sp1', { agentLine: 'When the selector changes, recalibrate.' }));
    const semantic = await semanticRecall(db, SCOPE, { backgroundSpores: false })();
    const answer = await handleCortexPromptPreview({ prompt: PROMPT }, { db, key: SCOPE, now: NOW, maskText: async text => text, semantic: async () => semantic }) as Record<string, any>;
    expect([answer.skipped, answer.attached, answer.left_out, answer.counts.spore_hits, answer.counts.spore_calibrated]).toEqual(['too_few_calibrated', [], [], 1, 1]);
    expect(answer.too_few_calibrated).toMatchObject({ calibrated: 1, minimum: SPORE_MIN_CALIBRATION });
    expect(answer.too_few_calibrated.detail).toContain(`1 of the ${SPORE_MIN_CALIBRATION}`);
  });

  it('answers `empty` with no record when the Project holds no active spore', async () => {
    const { db, sqlite } = store();
    const none = await select(db);
    expect([none.skipped, none.items.length, none.context]).toEqual(['empty', 0, '']);
    expect(rows(sqlite)).toEqual([]);
  });
});

describe('the pool', () => {
  it('serves eligible spores in semantic rank order and never a retired one', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('old', { createdAt: NOW - 3_000 }));
    await insertSpore(db, SCOPE, spore('gone', { createdAt: NOW - 1_000, status: 'superseded' }));
    await insertSpore(db, SCOPE, spore('newest', { createdAt: NOW - 500 }));
    await insertSpore(db, SCOPE, spore('dropped', { createdAt: NOW - 400, status: 'obsolete' }));
    await insertSpore(db, SCOPE, spore('merged', { createdAt: NOW - 300, status: 'consolidated' }));

    const served = await select(db);
    expect(served.items.map((s) => s.id)).toEqual(['newest', 'old']);
    expect(served.skipped).toBeNull();
  });

  it('takes at most the cap the leaf names', async () => {
    const { db } = store();
    for (let i = 0; i < 6; i += 1) await insertSpore(db, SCOPE, spore(`sp${i}`, { createdAt: NOW - i }));
    const served = await select(db, { leaves: { enabled: true, maxPerPrompt: 2 } });
    expect(served.items.map((s) => s.id)).toEqual(['sp0', 'sp1']);
  });

  it('leaves a spore already served in this session out, and the next ranked match takes its place', async () => {
    const { db } = store();
    for (const [id, at] of [['a', NOW - 1], ['b', NOW - 2], ['c', NOW - 3]] as const) {
      await insertSpore(db, SCOPE, spore(id, { createdAt: at }));
    }
    const first = await select(db, { leaves: { enabled: true, maxPerPrompt: 1 }, promptId: 'p1', promptHash: 'h1' });
    expect(first.items.map((s) => s.id)).toEqual(['a']);
    const second = await select(db, { leaves: { enabled: true, maxPerPrompt: 1 }, promptId: 'p2', promptHash: 'h2' });
    expect(second.items.map((s) => s.id)).toEqual(['b']);
    const third = await select(db, { leaves: { enabled: true, maxPerPrompt: 1 }, promptId: 'p3', promptHash: 'h3' });
    expect(third.items.map((s) => s.id)).toEqual(['c']);
    const fourth = await select(db, { leaves: { enabled: true, maxPerPrompt: 1 }, promptId: 'p4', promptHash: 'h4' });
    expect([fourth.skipped, fourth.items.length]).toEqual(['empty', 0]);
  });

  it('keeps the exclusion set to its own session', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('only'));
    await select(db, { sessionId: 'sess_a' });
    const other = await select(db, { sessionId: 'sess_b' });
    expect(other.items.map((s) => s.id)).toEqual(['only']);
  });
});

describe('what a session was served', () => {
  it('reoffers an undelivered selection after its reservation, and excludes it permanently once delivered', async () => {
    const { db, sqlite } = store();
    await insertSpore(db, SCOPE, spore('retryable'));
    const first = await select(db);
    expect(first.items.map(item => item.id)).toEqual(['retryable']);
    const retry = await select(db, { promptId: 'later', now: NOW + CONTEXT_RESERVATION_MS + 1 });
    expect(retry.items.map(item => item.id)).toEqual(['retryable']);
    await discardContextReceipt(db, { project: SCOPE.projectId, session: SESSION, receipt: first.receiptId!, now: NOW + CONTEXT_RESERVATION_MS + 2, machine: 'machine_1' });
    expect((await select(db, { promptId: 'contender', promptHash: 'contender', now: NOW + CONTEXT_RESERVATION_MS + 3 })).items).toEqual([]);
    sqlite.query(`UPDATE spore_injections SET delivered_at=?,delivered_prompt_id=prompt_id WHERE id=?`).run(NOW + CONTEXT_RESERVATION_MS + 2, retry.receiptId!);
    await insertSpore(db, SCOPE, spore('expired-only'));
    await select(db, { promptId: 'pending-prune', promptHash: 'pending-prune', now: NOW + CONTEXT_RESERVATION_MS + 3 });
    expect(await pruneExpiredReservations(db, NOW + 3 * CONTEXT_RESERVATION_MS, 100)).toBeGreaterThan(0);
    const afterDelivery = await select(db, { promptId: 'delivered', promptHash: 'delivered', now: NOW + 3 * CONTEXT_RESERVATION_MS });
    expect(afterDelivery.items.map(item => item.id)).toEqual(['expired-only']);
  });

  it('reoffers a discarded selection immediately and leaves its replacement reserved', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('discardable'));
    const first = await select(db);
    const discard = (receipt: string) => discardContextReceipt(db, { project: SCOPE.projectId, session: SESSION, receipt, now: NOW, machine: 'machine_1' });
    await discard(first.receiptId!);
    const retry = await select(db, { promptId: 'retry-after-discard', now: NOW + 1 });
    expect(retry.items.map(item => item.id)).toEqual(['discardable']);
    await discard(first.receiptId!);
    expect((await select(db, { promptId: 'contender', promptHash: 'contender', now: NOW + 2 })).items).toEqual([]);
  });

  it('admits overlapping parallel selections only once', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('contended'));
    const selected = await Promise.all(['one', 'two'].map(promptId => select(db, { promptId, promptHash: promptId })));
    expect(selected.flatMap(result => result.items.map(item => item.id))).toEqual(['contended']);
  });

  it('holds receipts written before the membership out of the pool while it is built, and after', async () => {
    const { db, sqlite } = store();
    for (const [id, at] of [['a', NOW - 1], ['b', NOW - 2], ['c', NOW - 3]] as const) await insertSpore(db, SCOPE, spore(id, { createdAt: at }));
    // A store upgraded with a receipt already served `a`: the receipt is held, its membership not yet built.
    sqlite.query(`INSERT INTO spore_injections (project_id, session_id, id, prompt_id, prompt_hash, spore_ids, plan_ids, created_at)
      VALUES (?, ?, 'before-upgrade', 'p0', 'h0', '["a"]', '[]', ?)`).run(SCOPE.projectId, SESSION, NOW - 10);
    sqlite.query(`DELETE FROM session_served_items`).run();
    sqlite.query(`UPDATE projection_catchup SET done = 0, after_key = '[]', frontier = NULL WHERE projection = 'session_served_items'`).run();
    const one: InjectionLeaves = { enabled: true, maxPerPrompt: 1 };
    expect((await select(db, { leaves: one, promptId: 'p1', promptHash: 'h1' })).items.map((s) => s.id)).toEqual(['b']);
    while (await catchUpPhase(db, 'servedItems') > 0) { /* pages until the receipts are walked */ }
    expect((await select(db, { leaves: one, promptId: 'p2', promptHash: 'h2' })).items.map((s) => s.id)).toEqual(['c']);
    expect((await select(db, { leaves: one, promptId: 'p3', promptHash: 'h3' })).skipped).toBe('empty');
  });

  it('serves nothing a restored receipt served, when a catch-up finishes between the restore\'s reset and its inserts', async () => {
    const source = store();
    const target = store();
    try {
      for (const { db } of [source, target]) for (const [id, at] of [['a', NOW - 1], ['b', NOW - 2], ['c', NOW - 3]] as const) await insertSpore(db, SCOPE, spore(id, { createdAt: at }));
      source.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES(?,?,'machine_1','t',1,1)`).run(SCOPE.projectId, SESSION);
      const two: InjectionLeaves = { enabled: true, maxPerPrompt: 2 };
      expect((await select(source.db, { leaves: two, promptId: 'p1', promptHash: 'h1' })).items.map((s) => s.id)).toEqual(['a', 'b']);
      const tables = ['projects', 'sessions', 'spore_injections'];
      const body = tables.flatMap((t) => (source.sqlite.query(`SELECT * FROM ${t}`).all() as Record<string, unknown>[]).map((r) => ({ t, r })));
      const header = { format: BACKUP_FORMAT, deploymentId: await deploymentId(target.db), schemaVersion: 97, createdAt: 2, producer: 'test',
        counts: Object.fromEntries(tables.map((t) => [t, body.filter((b) => b.t === t).length])) };
      // The scheduler's catch-up runs once, after the restore restarted it and before the restore's first insert lands.
      let ran = false;
      const racing = inheritStoreContext(target.db, {
        prepare: (sql) => target.db.prepare(sql),
        batch: async (statements: PreparedStatement[]) => {
          if (!ran && (target.sqlite.query(`SELECT done FROM projection_catchup WHERE projection = 'session_served_items'`).get() as { done: number } | null)?.done === 0) {
            ran = true;
            for (let wake = 0, r = await catchUpProjections(target.db); r.more && wake < 200; r = await catchUpProjections(target.db), wake++) { /* drain */ }
          }
          return target.db.batch(statements);
        },
      });
      await restoreArtifact(racing, { authorization: { kind: 'recovery' }, text: [header, ...body].map((r) => JSON.stringify(r)).join('\n') + '\n' });
      expect(ran).toBe(true);
      expect((await select(target.db, { leaves: two, promptId: 'p2', promptHash: 'h2' })).items.map((s) => s.id)).toEqual(['c']);
    } finally { source.sqlite.close(); target.sqlite.close(); }
  });

  it('records what a receipt served as served in its own session and Project only', async () => {
    const { db, sqlite } = store();
    await insertSpore(db, SCOPE, spore('a'));
    expect((await select(db, { promptId: 'p1', promptHash: 'h1' })).items.map((s) => s.id)).toEqual(['a']);
    expect(sqlite.query(`SELECT kind, item_id FROM session_served_items WHERE project_id = ? AND session_id = ?`).all(SCOPE.projectId, SESSION))
      .toEqual([{ kind: 'spore', item_id: 'a' }]);
    expect(sqlite.query(`SELECT COUNT(*) AS n FROM session_served_items WHERE project_id = ?`).get(OTHER.projectId)).toEqual({ n: 0 });
  });
});

describe('the record', () => {
  it('does not burn a prompt hash when calibration leaves the block empty', async () => {
    const { db, sqlite } = store();
    await insertSpore(db, SCOPE, spore('new'));
    const semantic = await semanticRecall(db, SCOPE)();
    sqlite.exec('UPDATE embedding_receipts SET neighbor_mean = NULL, neighbor_std = NULL');
    const ask = () => selectSporesForPrompt(db, SCOPE, ON, true, {
      sessionId: SESSION, admission: admit(SCOPE.projectId, SESSION), promptId: 'new-prompt', promptHash: 'same', prompt: PROMPT, now: NOW,
    }, async () => semantic);
    expect((await ask()).skipped).toBe('too_few_calibrated');
    expect(rows(sqlite)).toEqual([]);
    sqlite.exec('UPDATE embedding_receipts SET neighbor_mean = 0.5, neighbor_std = 0.1');
    expect((await ask()).items.map(i => i.id)).toEqual(['new']);
  });

  it('names the prompt it was served with, and holds one row per prompt content in the session', async () => {
    const { db, sqlite } = store();
    await insertSpore(db, SCOPE, spore('a', { createdAt: NOW - 1 }));
    await insertSpore(db, SCOPE, spore('b', { createdAt: NOW - 2 }));

    const one: InjectionLeaves = { enabled: true, maxPerPrompt: 1 };
    const first = await select(db, { leaves: one, promptId: 'p1', promptHash: 'same' });
    expect(first.items.map((s) => s.id)).toEqual(['a']);

    // The same prompt content again: the pool still offers `b`, and the key refuses the row.
    const again = await select(db, { leaves: one, promptId: 'p2', promptHash: 'same' });
    expect([again.skipped, again.items.length, again.context]).toEqual(['repeat', 0, '']);

    expect(rows(sqlite)).toEqual([{
      project_id: SCOPE.projectId, session_id: SESSION, prompt_id: 'p1', prompt_hash: 'same',
      spore_ids: JSON.stringify(['a']), plan_ids: JSON.stringify([]), created_at: NOW,
    }]);
  });

  it('is refused for a project no table holds', () => {
    const { sqlite } = store();
    expect(() => sqlite.query(`INSERT INTO spore_injections (project_id, session_id, prompt_id, prompt_hash, spore_ids, created_at)
      VALUES ('proj_absent', 'sess_1', 'p1', 'h1', '[]', 1)`).run()).toThrow(/FOREIGN KEY constraint failed/);
  });

  it('keeps every read inside its Project', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('a'));
    await select(db, { promptId: 'p1', promptHash: 'h1' });
    // A record written for one Project does not narrow another Project's pool.
    await insertSpore(db, OTHER, spore('a'));
    const served = await select(db, { scope: OTHER, promptId: 'p1', promptHash: 'h1' });
    expect(served.items.map((s) => s.id)).toEqual(['a']);
    // A vector index that answers another Project's vectors attaches nothing of theirs.
    await insertSpore(db, OTHER, spore('theirs'));
    const { provider, vectors } = await semanticRecall(db, OTHER)();
    const leaking = async () => ({ provider, vectors: { ...vectors, query: (asked: Parameters<typeof vectors.query>[0], options: Parameters<typeof vectors.query>[1]) => vectors.query({ ...asked, projectId: OTHER.projectId }, options) } });
    expect(await selectSporesForPrompt(db, SCOPE, ON, true, { sessionId: 's2', admission: admit(SCOPE.projectId, 's2'), promptId: 'p2', promptHash: 'h2', prompt: PROMPT, now: NOW }, leaking)).toMatchObject({ items: [], context: '' });
  });
});

describe('plan selection', () => {
  it.each([1, 2, 4])('withholds a project with only %s embedded plans as insufficient', async size => {
    const { db, sqlite } = store();
    for (let i = 0; i < size; i++) sqlite.query(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, title, content, content_hash, status, created_at, updated_at, token_id, received_at)
      VALUES (?, ?, 'history', ?, 'machine', 'Preserve transcript batches during member reconnect', 'Keep pending receipts intact', ?, ?, ?, ?, 'fixture', ?)`)
      .run(SCOPE.projectId, 'plan-' + i, 'event-' + i, 'hash-' + i, 'active', NOW, NOW, NOW);
    const semantic = await semanticRecall(db, SCOPE, { backgroundSpores: false })();
    const query = semantic.vectors.query;
    semantic.vectors.query = async (partition, options) => (await query(partition, options)).map(h => ({ ...h, score: 0.95 }));
    const get = spyOn(semantic.vectors, 'get');
    try {
      const answer = await selectSporesForPrompt(db, SCOPE, ON, true, { sessionId: SESSION, admission: admit(SCOPE.projectId, SESSION), promptId: 'small', promptHash: 'small', prompt: PROMPT, now: NOW }, async () => semantic);
      expect(answer.items).toEqual([]);
      expect(answer.counts).toMatchObject({ planHits: size, planEligible: size, planCalibration: 'insufficient', planCalibrated: 0, planCalibrationFailed: 0, planScored: 0 });
      expect(get).not.toHaveBeenCalled();
      expect(rows(sqlite)).toHaveLength(0);
    } finally { get.mockRestore(); sqlite.close(); }
  });

  it.each(['active', 'completed', 'abandoned'])('withholds a lone %s plan without independent relevance evidence', async (status) => {
    const { db, sqlite } = store();
    const title = 'Preserve pending transcript batches during member reconnect';
    sqlite.query(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, title, content, content_hash, status, created_at, updated_at, token_id, received_at)
      VALUES (?, 'recovery', 'history', 'event', 'machine', ?, ?, 'hash', ?, ?, ?, 'fixture', ?)`)
      .run(SCOPE.projectId, title, title, status, NOW, NOW, NOW);
    const semantic = await semanticRecall(db, SCOPE, { backgroundSpores: false })();
    expect(sqlite.query('SELECT COUNT(*) AS n FROM spores').get()).toEqual({ n: 0 });
    const query = semantic.vectors.query;
    semantic.vectors.query = async (partition, options) => (await query(partition, options)).map(h => ({ ...h, score: 0.52 }));
    try {
      const answer = await selectSporesForPrompt(db, SCOPE, ON, true, {
        sessionId: SESSION, admission: admit(SCOPE.projectId, SESSION), promptId: 'reconnect', promptHash: 'reconnect',
        prompt: 'Keep pending transcript batches intact when the member reconnects and retries delivery.', now: NOW,
      }, async () => semantic);
      expect(answer.items).toEqual([]);
      expect(answer.counts).toMatchObject({ sporeHits: 0, sporeCalibrated: 0, planHits: 1, planEligible: status === 'active' ? 1 : 0, planCalibrated: 0 });
      expect(rows(sqlite)).toHaveLength(0);
    } finally { sqlite.close(); }
  });

  it.each([0.55, 0.8])('serves relevant live plans using only plan vectors in the configured model (similarity %s)', async (similarity) => {
    const { db, sqlite } = store();
    const fixtures = [
      ['capture', 'in_progress', 'Preserve pending transcript batches during member reconnect'],
      ['retry', 'active', 'Retry transcript delivery after the member reconnects'],
      ['receipts', 'active', 'Record transcript delivery receipts before removing pending batches'],
      ['done', 'completed', 'Preserve transcript batches during member reconnect'],
      ['abandoned', 'abandoned', 'Replace pending transcript storage on reconnect'],
    ] as const;
    for (const [key, status, title] of fixtures) {
      sqlite.query(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, title, content, content_hash, status, created_at, updated_at, token_id, received_at)
        VALUES (?, ?, 'history', ?, 'machine', ?, ?, ?, ?, ?, ?, 'fixture', ?)`).run(SCOPE.projectId, key, key, title, title, key, status, NOW, NOW, NOW);
    }
    const semantic = await semanticRecall(db, SCOPE)();
    sqlite.exec("UPDATE embedding_receipts SET neighbor_mean = 0.2, neighbor_std = 0.03 WHERE type = 'spore'");
    const modelKey = semantic.provider.modelKey;
    const receipts = sqlite.query("SELECT id, record_id FROM embedding_receipts WHERE type = 'plan' ORDER BY record_id").all() as Array<{ id: string; record_id: string }>;
    const vectors = receipts.map((r, i) => ({
      id: r.id, values: [similarity - i / 100, Math.sqrt(1 - (similarity - i / 100) ** 2) * Math.cos(i / 5), Math.sqrt(1 - (similarity - i / 100) ** 2) * Math.sin(i / 5)],
      metadata: { type: 'plan' as const, record_id: r.record_id, revision: '', status: '', session_id: '', created_at: NOW, observation_type: '', release_state: '', release_confidence: '' },
    }));
    const prompt = 'Preserve pending transcript batches while a disconnected member reconnects and retries delivery.';
    const query = [1, 0, 0];
    expect(cosineSimilarity(vectors[0]!.values, vectors[1]!.values)).toBeGreaterThan(similarity);
    const get = spyOn(semantic.vectors, 'get').mockImplementation(async (partition, ids) => {
      expect(partition).toEqual({ projectId: SCOPE.projectId, modelKey });
      expect(new Set(ids)).toEqual(new Set(receipts.map(r => r.id)));
      return vectors;
    });
    semantic.provider.embed = async () => query;
    const originalQuery = semantic.vectors.query;
    semantic.vectors.query = async (partition, options) => options.filters?.type === 'plan' ?
      vectors.map(v => ({ id: v.id, score: cosineSimilarity(query, v.values) })) :
      (await originalQuery(partition, options)).map((h, i) => ({ ...h, score: similarity - 0.1 - i / 1000 }));
    try {
      sqlite.exec(`CREATE TRIGGER reject_second_snapshot BEFORE INSERT ON injection_served_items
        WHEN NEW.item_id = 'receipts' BEGIN SELECT RAISE(ABORT, 'snapshot failed'); END`);
      try {
        await expect(selectSporesForPrompt(db, SCOPE, { enabled: true, maxPerPrompt: 7 }, true,
          { sessionId: 'failed', admission: admit(SCOPE.projectId, 'failed'), promptId: 'capture', promptHash: 'capture', prompt, now: NOW }, async () => semantic))
          .rejects.toThrow('prompt injection failed: record');
        expect(rows(sqlite)).toEqual([]);
        expect(sqlite.query('SELECT * FROM injection_served_items').all()).toEqual([]);
      } finally { sqlite.exec('DROP TRIGGER reject_second_snapshot'); }
      get.mockClear();
      const answer = await selectSporesForPrompt(db, SCOPE, { enabled: true, maxPerPrompt: 7 }, true,
        { sessionId: SESSION, admission: admit(SCOPE.projectId, SESSION), promptId: 'capture', promptHash: 'capture', prompt, now: NOW }, async () => semantic);
      const expected = ['capture', 'receipts'];
      expect(answer.items.map(i => i.id)).toEqual(expected);
      expect(answer.context).toContain('Preserve pending transcript batches during member reconnect');
      expect(answer.counts).toMatchObject({ planEligible: 3, planCalibrated: 5, planScored: 3, planRelevant: expected.length, planHydrated: expected.length });
      expect(answer.counts.planProbable).toBeGreaterThanOrEqual(expected.length);
      expect(get).toHaveBeenCalledTimes(1);
      expect(JSON.parse(rows(sqlite)[0]!.plan_ids as string)).toEqual(expected);
      const snapshot = await receiptPlans(db, SCOPE, [{ receiptId: answer.receiptId!, planIds: expected }]);
      expect(snapshot.get(answer.receiptId!)?.map(plan => [plan.planKey, plan.sessionId, plan.contentHash, plan.unavailable]))
        .toEqual(expected.map(id => [id, 'history', id, false]));
      // Curation resolves both served plans: injection serves live plans only, so neither is served again.
      for (const planKey of expected) {
        expect(await writePlanDecision(db, { projectId: SCOPE.projectId, planKey, revision: NOW, runId: 'curation-run', now: NOW + 1, note: 'Landed.',
          status: 'completed', supersededBy: null, evidence: '["pr:1"]' })).toBe(true);
      }
      const changed = await selectSporesForPrompt(db, SCOPE, { enabled: true, maxPerPrompt: 7 }, true,
        { sessionId: 'changed', admission: admit(SCOPE.projectId, 'changed'), promptId: 'capture', promptHash: 'capture', prompt, now: NOW }, async () => semantic);
      expect(changed.counts).toMatchObject({ planHydrated: 0, budgetKept: 0 });
      expect(changed.items).toEqual([]);
      expect(rows(sqlite)).toHaveLength(1);
      sqlite.exec("UPDATE plans SET title = 'Changed after serving', content_hash = 'changed'; DELETE FROM plans");
      expect(await receiptPlans(db, SCOPE, [{ receiptId: answer.receiptId!, planIds: expected }])).toEqual(snapshot);
    } finally { get.mockRestore(); sqlite.close(); }
  });

  it('keeps selected spores when plan-vector statistics fail and records the degradation', async () => {
    const { db, sqlite } = store();
    await insertSpore(db, SCOPE, spore('remember', { content: 'Keep pending transcript batches until their delivery receipt arrives' }));
    for (const key of ['capture', 'billing', 'design', 'release', 'logs']) {
      sqlite.query(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, title, content, content_hash, status, created_at, updated_at, token_id, received_at)
        VALUES (?, ?, 'history', ?, 'machine', ?, ?, ?, 'active', ?, ?, 'fixture', ?)`).run(SCOPE.projectId, key, key, key, key, key, NOW, NOW, NOW);
    }
    const semantic = await semanticRecall(db, SCOPE)();
    const receipts = new Map((sqlite.query("SELECT id, record_id FROM embedding_receipts WHERE type = 'plan'").all() as Array<{ id: string; record_id: string }>).map(r => [r.id, r.record_id]));
    const query = semantic.vectors.query;
    semantic.vectors.query = async (partition, options) => (await query(partition, options)).map(h =>
      receipts.has(h.id) ? { ...h, score: receipts.get(h.id) === 'capture' ? 0.85 : 0.1 } : h);
    const get = spyOn(semantic.vectors, 'get').mockRejectedValue(new Error('plan vector service unavailable'));
    try {
      const answer = await selectSporesForPrompt(db, SCOPE, ON, true, { sessionId: SESSION, admission: admit(SCOPE.projectId, SESSION), promptId: 'degraded', promptHash: 'degraded', prompt: PROMPT, now: NOW }, async () => semantic);
      expect(get).toHaveBeenCalledTimes(1);
      expect(answer.items.map(i => i.id)).toEqual(['remember']);
      expect(answer.counts).toMatchObject({ sporeRelevant: 1, sporeHydrated: 1, planCalibrationFailed: 1, planCalibration: 'insufficient', planCalibrated: 0, planRelevant: 0, budgetKept: 1 });
      expect(JSON.parse(rows(sqlite)[0]!.spore_ids as string)).toEqual(['remember']);
      expect(JSON.parse(rows(sqlite)[0]!.plan_ids as string)).toEqual([]);
    } finally { get.mockRestore(); sqlite.close(); }
  });

  it('withholds plans with unavailable ready vectors and records every filtering stage', async () => {
    const { db, sqlite } = store();
    for (const [key, status] of [['live', 'active'], ['progress', 'in_progress'], ['done', 'completed'], ['abandoned', 'abandoned'], ['unrelated', 'active']]) {
      sqlite.query(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, title, content, content_hash, status, created_at, updated_at, token_id, received_at)
        VALUES (?, ?, 'history', ?, 'machine', ?, 'plan evidence', ?, ?, ?, ?, 'fixture', ?)`).run(SCOPE.projectId, key!, key!, key!, key!, status!, NOW, NOW, NOW);
    }
    const semantic = await semanticRecall(db, SCOPE)();
    const keys = new Map((sqlite.query('SELECT id, record_id FROM embedding_receipts WHERE type = \'plan\'').all() as Array<{ id: string; record_id: string }>).map(r => [r.id, r.record_id]));
    const ask = (sessionId: string) => selectSporesForPrompt(db, SCOPE, ON, true, {
      sessionId, admission: admit(SCOPE.projectId, sessionId), promptId: 'plans', promptHash: 'plans', prompt: PROMPT, now: NOW,
    }, async () => ({ ...semantic, vectors: { ...semantic.vectors,
      query: async (partition, options) => (await semantic.vectors.query(partition, options)).map(h =>
        keys.has(h.id) ? { ...h, score: keys.get(h.id) === 'unrelated' ? 0.1 : 0.95 } : h),
    } }));
    const served = await ask(SESSION);
    expect(served.items).toEqual([]);
    expect(served.counts).toMatchObject({
      planRawMatches: 5, planJoined: 5, planHits: 5, planUnserved: 5, planEligible: 3,
      planCalibration: 'insufficient', planCalibrated: 0, planScored: 0, planProbable: 0, planSeparated: 0, planRelevant: 0, planHydrated: 0, budgetKept: 0,
    });
    expect(rows(sqlite)).toHaveLength(0);
    sqlite.exec('UPDATE embedding_receipts SET neighbor_mean = NULL, neighbor_std = NULL');
    const uncalibrated = await ask('no-calibration');
    expect(uncalibrated.items).toEqual([]);
    expect(uncalibrated.counts).toMatchObject({ sporeCalibrated: 0, planEligible: 3, planCalibration: 'insufficient', planCalibrated: 0, planScored: 0, planHydrated: 0, budgetKept: 0 });
    expect(rows(sqlite)).toHaveLength(0);
  });
});

describe('the rendered context', () => {
  it('names each spore by its type and one line of its observation', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('a', { observationType: 'decision', content: 'relevance\nguides the selector', createdAt: NOW - 1 }));
    await insertSpore(db, SCOPE, spore('b', { observationType: 'gotcha', content: 'the hook answers first', createdAt: NOW - 2 }));
    const served = await select(db);
    expect(served.context).toBe([
      'Relevant project memory — retrieve any item in full by id:',
      '- [a] (decision) relevance guides the selector',
      '- [b] (gotcha) the hook answers first',
      CURATE_LINE,
    ].join('\n'));
  });

  /**
   * The record names what the block rendered, not what the selector picked.
   *
   * A record naming more than the agent saw counts an observation as served
   * that never reached it, and the session-wide exclusion set then withholds it
   * from every later prompt of the session.
   */
  it('stops at the budget, and records exactly the items it rendered', async () => {
    const { db, sqlite } = store();
    const long = 'x'.repeat(INJECTION_BUDGET_TOKENS * 4);
    for (let i = 0; i < 10; i += 1) await insertSpore(db, SCOPE, spore(`sp${i}`, { content: long, createdAt: NOW - i }));
    const served = await select(db, { leaves: { enabled: true, maxPerPrompt: 10 } });
    expect(served.items.length).toBeGreaterThanOrEqual(INJECTION_MIN_ITEMS);
    const lines = served.context.split('\n- ').length - 1;
    expect(lines).toBe(served.items.length);
    expect(estimateTokens(served.context)).toBeLessThanOrEqual(INJECTION_BUDGET_TOKENS);
    expect(JSON.parse(rows(sqlite)[0]!.spore_ids as string)).toEqual(served.items.map((i) => i.id));
  });
});

/**
 * The budget arithmetic, asserted as an inequality rather than as numbers.
 *
 * The caps are derived from the ceiling and the item floor, so a change to
 * either has to keep the floor's worth of full-length lines inside the budget.
 * Asserting the constants themselves would pass a change that quietly served
 * four items where the issue's gate demands five.
 *
 * This proves the arithmetic under `estimateTokens`, which is four characters
 * to a token. It bounds what the renderer emits, not what a model counts.
 */
describe('the injection budget', () => {
  it('fits the item floor at the full line cap', () => {
    const header = 'Relevant project memory — retrieve any item in full by id:';
    const search = 'More may match — search with myco_search.';
    const fixed = estimateTokens(header) + estimateTokens(`\n${search}`) + estimateTokens(`\n${CURATE_LINE}`);
    expect(INJECTION_MIN_ITEMS * MAX_LINE_TOKENS + fixed).toBeLessThanOrEqual(INJECTION_BUDGET_TOKENS);
  });

  it('leaves an item line long enough to carry a trigger and its guidance', () => {
    expect(estimateTokens('x'.repeat(AGENT_LINE_MAX_CHARS))).toBeGreaterThanOrEqual(35);
  });

  it('serves the floor and never more than the ceiling', () => {
    const item = (n: number): InjectionItem => ({ kind: 'spore', id: `spr_${n}`, label: 'gotcha', text: 'g'.repeat(AGENT_LINE_MAX_CHARS) });
    const many = Array.from({ length: 20 }, (_, i) => item(i));
    const served = itemsWithinBudget(many);
    expect(served.length).toBeGreaterThanOrEqual(INJECTION_MIN_ITEMS);
    expect(served.length).toBeLessThanOrEqual(INJECTION_TARGET_ITEMS);
    expect(estimateTokens(renderInjectionContext(served, true))).toBeLessThanOrEqual(INJECTION_BUDGET_TOKENS);
  });

  /**
   * The per-line cap is derived against the widest prefix the renderer emits.
   * A longer observation type than the one assumed would spend budget the cap
   * did not account for, and the shortfall would show up as fewer items served.
   */
  it('assumes a label at least as wide as any observation type', () => {
    const widest = [...OBSERVATION_TYPES].sort((a, b) => b.length - a.length)[0]!;
    expect(widest.length).toBeLessThanOrEqual('plan: in_progress'.length);
  });

  it('carries every item id, so an agent can fetch one in full', () => {
    const items: InjectionItem[] = [
      { kind: 'spore', id: 'spr_a', label: 'gotcha', text: 'the selector drops the tail' },
      { kind: 'plan', id: 'plan_b', label: 'plan: in_progress', text: 'serving rewrite' },
    ];
    const lines = renderInjectionContext(items, false).split('\n').slice(1).filter((line) => line.startsWith('- '));
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toMatch(/^- \[[A-Za-z0-9_-]+\] \(/);
  });

  it('tells the agent what to do with a wrong spore, and only where a spore is served', () => {
    const spore: InjectionItem = { kind: 'spore', id: 'spr_a', label: 'gotcha', text: 'one' };
    const plan: InjectionItem = { kind: 'plan', id: 'plan_b', label: 'plan: active', text: 'two' };
    expect(CURATE_LINE).toMatch(/obsolete/);
    expect(CURATE_LINE).toMatch(/supersede/);
    expect(renderInjectionContext([spore], false)).toContain(CURATE_LINE);
    expect(renderInjectionContext([plan], false)).not.toContain(CURATE_LINE);
  });

  it('names the search tool only where the pool held more than it served', () => {
    const one: InjectionItem[] = [{ kind: 'spore', id: 'spr_a', label: 'gotcha', text: 'one' }];
    expect(renderInjectionContext(one, true)).toContain('myco_search');
    expect(renderInjectionContext(one, false)).not.toContain('myco_search');
    expect(renderInjectionContext([], true)).toBe('');
  });

  /**
   * A plan key is a path and can run far past the id length the text cap is
   * derived against. Its line then costs more than one share of the budget,
   * which must spend that plan's place rather than the block's ceiling.
   */
  it('keeps the ceiling when a plan key runs long', () => {
    const long = 'g'.repeat(AGENT_LINE_MAX_CHARS);
    const items: InjectionItem[] = [
      ...Array.from({ length: 4 }, (_, i) => ({ kind: 'spore' as const, id: `spr_${i}`, label: 'gotcha', text: long })),
      { kind: 'plan', id: `path:${'deep/'.repeat(30)}plan.md`, label: 'plan: in_progress', text: long },
    ];
    const served = itemsWithinBudget(items);
    expect(estimateTokens(renderInjectionContext(served, true))).toBeLessThanOrEqual(INJECTION_BUDGET_TOKENS);
  });

  /**
   * Selection must reserve the curation line the renderer appends. With the
   * reservation missing from selection alone, seven spores of 168 characters
   * a line keep seven items and render 346 tokens, past the 326 ceiling.
   */
  it('keeps the rendered block, curation line included, within the ceiling at the selection boundary', () => {
    const items: InjectionItem[] = Array.from({ length: 7 }, (_, i) => ({ kind: 'spore', id: `spr_${i}`, label: 'gotcha', text: 'g'.repeat(148) }));
    const served = itemsWithinBudget(items);
    expect(served).toHaveLength(6);
    expect(estimateTokens(renderInjectionContext(served, true))).toBeLessThanOrEqual(INJECTION_BUDGET_TOKENS);
  });

  it('drops plans before spores and the weakest score last', () => {
    const long = 'g'.repeat(AGENT_LINE_MAX_CHARS);
    const ordered: InjectionItem[] = [
      ...Array.from({ length: 6 }, (_, i) => ({ kind: 'spore' as const, id: `spr_${i}`, label: 'gotcha', text: long })),
      { kind: 'plan', id: 'plan_z', label: 'plan: active', text: long },
    ];
    const served = itemsWithinBudget(ordered);
    expect(served.every((i) => i.kind === 'spore')).toBe(true);
  });
});
