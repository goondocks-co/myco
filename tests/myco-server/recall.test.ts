import { significantStatement } from '../../packages/myco-server/src/db/sql-statements.js';
/**
 * Recall: the capability gate over everything, the contributors and the order
 * they stand in, the once-per-session records, the bounds at a part boundary,
 * and the two routes that serve them.
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import worker from '@myco-server-worker/index.js';
import { seededSqlite } from './helpers/d1.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { issueMemberToken } from './helpers/member-token.js';
import { composePromptContext, composeSessionContext, recordSessionInjection, type RecallLeaves, type SessionContextKind } from '@myco-server-worker/core/recall.js';
import { projectLine } from '@goondocks/myco-shared/recall';
import { sessionWriteAdmission } from '@myco-server-worker/ingest/projections.js';

import { INSTRUCTIONS_TEMPLATE_LEAF, settingsWriter } from '@myco-server-worker/core/settings.js';

import { type SporeInsert } from '@myco-server-worker/core/spores.js';
import { insertSpore } from '@myco-server-worker/db/spores/records.js';
import type { PreparedStatement, RelationalStore } from '@myco-server-worker/core/adapters.js';
import type { ProjectKey } from '@myco-server-worker/read/scope.js';
import { memberHeaders, sqliteEnv } from './helpers/fixtures.js';
import { semanticRecall } from './helpers/semantic-recall.js';

import { type InjectionCounts } from '@myco-server-worker/core/injection.js';

/** The admission a write by this rig's machine carries; a session no machine holds yet is writable. */
const admit = (projectId: string, sessionId: string) => sessionWriteAdmission({ projectId, machineId: 'machine_1' }, sessionId);

const SCOPE: ProjectKey = { projectId: 'proj_one' };
const OTHER: ProjectKey = { projectId: 'proj_two' };
const AGENT = 'agent_1';
const NOW = 1_700_000_000_000;
const SESSION = 'sess_1';
/** Plain enough to carry no planning intent, long enough to clear the selector's floor. */
const PROMPT = 'what did we settle on for the selector';
const PLANNING_PROMPT = 'let us write the implementation plan for the selector';

const TEMPLATE = '# Project guidance\nKeep the plan current.';

const ON: RecallLeaves = {
  injection: { enabled: true, maxPerPrompt: 3 },
  planNudge: true,
  instructionsAtSessionStart: true,
  instructionsAtSubagentStart: true,
  instructionsTemplate: TEMPLATE,
};

/** The Project line every session start carries, whatever else it does. */
const PROJECT_LINE = projectLine(SCOPE.projectId);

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

const compose = (
  db: RelationalStore,
  over: Partial<{ leaves: RecallLeaves; capabilityOn: boolean; scope: ProjectKey; sessionId: string; promptId: string; text: string; now: number }> = {},
) => composePromptContext(db, over.scope ?? SCOPE, over.leaves ?? ON, over.capabilityOn ?? true, {
  sessionId: over.sessionId ?? SESSION,
  admission: admit((over.scope ?? SCOPE).projectId, over.sessionId ?? SESSION),
  promptId: over.promptId ?? 'p1',
  text: over.text ?? PROMPT,
  now: over.now ?? NOW,
}, semanticRecall(db, over.scope ?? SCOPE));

const sessionRows = (sqlite: Database) =>
  sqlite.query(`SELECT project_id, session_id, kind, created_at FROM session_injections`).all() as Record<string, string | number>[];

describe('the plan nudge', () => {

  it('keeps the record to its own session and its own Project', async () => {
    const { db, sqlite } = store();
    await compose(db, { text: PLANNING_PROMPT, sessionId: 'sess_a' });
    // Another session of the same Project, and the same session of another Project.
    expect((await compose(db, { text: PLANNING_PROMPT, sessionId: 'sess_b' })).parts).toEqual([{ kind: 'plan-nudge' }]);
    expect((await compose(db, { scope: OTHER, text: PLANNING_PROMPT, sessionId: 'sess_a' })).parts).toEqual([{ kind: 'plan-nudge' }]);
    expect(sessionRows(sqlite).map((r) => [r.project_id, r.session_id])).toEqual([
      [SCOPE.projectId, 'sess_a'], [SCOPE.projectId, 'sess_b'], [OTHER.projectId, 'sess_a'],
    ]);
    expect(await recordSessionInjection(db, SCOPE, 'sess_a', 'plan-nudge', NOW, admit(SCOPE.projectId, 'sess_a'))).toEqual({ outcome: 'repeat' });
    expect(await recordSessionInjection(db, SCOPE, 'sess_a', 'cortex', NOW, admit(SCOPE.projectId, 'sess_a'))).toEqual({ outcome: 'recorded' });
  });
});

describe('the composed block', () => {

  it('records a contributor throw under its prompt and emits its coded cause', async () => {
    const { db, sqlite } = store();
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const answer = await composePromptContext(db, OTHER, ON, true, { sessionId: SESSION, admission: admit(OTHER.projectId, SESSION), promptId: 'failed', text: PROMPT, now: NOW }, async () => { throw new RangeError('private provider text'); });
      expect(answer).toEqual({ answerId: expect.any(String), context: '', parts: [], skipped: ['spores', 'plan-nudge:no_intent'] });
      expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({ kind: 'recall_contributor_failed', projectId: OTHER.projectId, sessionId: SESSION, promptId: 'failed', contributor: 'spores', error: 'parse', operation: 'embed' });
      const rows = sqlite.query('SELECT project_id, session_id, prompt_id, outcome, context_chars, parts, skipped, failures FROM prompt_context_answers').all();
      expect(rows).toEqual([{ project_id: OTHER.projectId, session_id: SESSION, prompt_id: 'failed', outcome: 'empty', context_chars: 0, parts: '[]', skipped: JSON.stringify(answer.skipped), failures: JSON.stringify([{ contributor: 'spores', error: 'parse', operation: 'embed' }]) }]);
      expect(JSON.stringify(rows)).not.toContain('private provider text');
      expect(JSON.stringify(log.mock.calls)).not.toContain('private provider text');
    } finally { log.mockRestore(); sqlite.close(); }
  });

  it('keeps every answer attempt, including capability refusals and repeat gates, queryable under its prompt', async () => {
    const { db, sqlite } = store();
    try {
      await compose(db, { capabilityOn: false });
      await compose(db, { text: PLANNING_PROMPT });
      await compose(db, { text: PLANNING_PROMPT });
      const rows = sqlite.query('SELECT outcome, skipped FROM prompt_context_answers WHERE project_id = ? AND session_id = ? AND prompt_id = ? ORDER BY rowid').all(SCOPE.projectId, SESSION, 'p1');
      expect(rows).toEqual([
        { outcome: 'empty', skipped: '["capability"]' },
        { outcome: 'served', skipped: '["spores:empty"]' },
        { outcome: 'empty', skipped: '["spores:empty","plan-nudge:repeat"]' },
      ]);
    } finally { sqlite.close(); }
  });

  it('serves committed context and reports a failed answer journal write', async () => {
    const { db, sqlite } = store();
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await insertSpore(db, SCOPE, spore('a'));
      sqlite.exec(`CREATE TRIGGER journal_unavailable BEFORE INSERT ON prompt_context_answers BEGIN SELECT RAISE(ABORT, 'fixture constraint failed'); END`);
      const served = await compose(db);
      expect(served.context).toContain('content of a');
      expect(sqlite.query('SELECT COUNT(*) AS n FROM spore_injections').get()).toEqual({ n: 1 });
      expect(sqlite.query('SELECT COUNT(*) AS n FROM prompt_context_answers').get()).toEqual({ n: 0 });
      expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({ kind: 'recall_answer_unrecorded', projectId: SCOPE.projectId, sessionId: SESSION, promptId: 'p1', error: 'constraint' });
    } finally { log.mockRestore(); sqlite.close(); }
  });
});

describe('prompt selection diagnostics', () => {
  const selectionOf = (sqlite: Database, promptId: string): InjectionCounts => JSON.parse((sqlite.query('SELECT selection FROM prompt_context_answers WHERE prompt_id = ?').get(promptId) as { selection: string }).selection);

  it('preserves completed receipt chunks when a later join throws', async () => {
    const { db, sqlite } = store();
    for (let i = 0; i < 100; i++) await insertSpore(db, SCOPE, spore(`chunk-${i}`));
    const semantic = await semanticRecall(db, SCOPE)();
    let joins = 0;
    const joining = new WeakSet<PreparedStatement>();
    const wrap = (statement: PreparedStatement): PreparedStatement => {
      const wrapped: PreparedStatement = { ...statement, bind: (...values) => wrap(statement.bind(...values)) };
      joining.add(wrapped);
      return wrapped;
    };
    const failingDb: RelationalStore = { ...db,
      prepare: sql => {
        const statement = db.prepare(sql);
        return significantStatement(sql).startsWith('WITH hits AS MATERIALIZED') ? wrap(statement) : statement;
      },
      batch: async statements => {
        if (statements.some(statement => joining.has(statement)) && ++joins === 2) throw new Error('receipt chunk unavailable');
        return db.batch(statements);
      },
    };
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await composePromptContext(failingDb, SCOPE, ON, true, { sessionId: SESSION, admission: admit(SCOPE.projectId, SESSION), promptId: 'partial-join', text: PROMPT, now: NOW }, async () => semantic);
      expect(joins).toBe(2);
      expect(selectionOf(sqlite, 'partial-join')).toMatchObject({ sporeRawMatches: 100, sporeJoined: 90, sporeHits: 90, sporeHydrated: 0, budgetKept: 0 });
      expect(sqlite.query('SELECT failures FROM prompt_context_answers').get()).toEqual({ failures: '[{"contributor":"spores","error":"unknown","operation":"candidates"}]' });
    } finally { log.mockRestore(); sqlite.close(); }
  });
});

// ---------------------------------------------------------------------------
// Session start and subagent start
// ---------------------------------------------------------------------------

const forSession = (
  db: RelationalStore,
  over: Partial<{ leaves: RecallLeaves; capabilityOn: boolean; scope: ProjectKey; sessionId: string; kind: SessionContextKind; agentId: string; agentType: string; compaction: number; now: number }> = {},
) => composeSessionContext(db, over.scope ?? SCOPE, over.leaves ?? ON, over.capabilityOn ?? true, {
  sessionId: over.sessionId ?? SESSION,
  ...(over.kind === 'compact' ? { kind: 'compact' as const, compaction: over.compaction ?? 1 } : { kind: over.kind ?? 'start' }),
  agentId: over.agentId,
  agentType: over.agentType,
  now: over.now ?? NOW,
}, { admission: admit((over.scope ?? SCOPE).projectId, over.sessionId ?? SESSION) });

describe('a subagent start', () => {

  it('serves every delegation, keyed on its own id, and the session start beside them', async () => {
    const { db, sqlite } = store();
    // Two delegations of one type are two subagents, and each is served.
    for (const agentId of ['a1', 'a2']) {
      const served = await forSession(db, { kind: 'subagent', agentId, agentType: 'code-reviewer' });
      expect({ agentId, parts: served.parts, kind: served.kind })
        .toEqual({ agentId, parts: [{ kind: 'project' }, { kind: 'instructions' }], kind: `cortex:${agentId}` });
    }
    // The same delegation twice is one subagent.
    expect(await forSession(db, { kind: 'subagent', agentId: 'a1', agentType: 'code-reviewer' }))
      .toEqual({ context: '', parts: [], skipped: ['repeat'], kind: 'cortex:a1' });
    // A harness naming no id falls to the type, and one naming neither to a single name.
    expect((await forSession(db, { kind: 'subagent', agentType: 'explorer' })).kind).toBe('cortex:explorer');
    expect((await forSession(db, { kind: 'subagent' })).kind).toBe('cortex:unknown');
    expect((await forSession(db, { kind: 'start' })).parts).toEqual([{ kind: 'project' }, { kind: 'instructions' }]);
    expect(sessionRows(sqlite)).toHaveLength(5);
  });

  it('holds the instructions back where the Deployment switched the subagent surface off', async () => {
    const { db } = store();
    expect(await forSession(db, { kind: 'subagent', agentType: 'code-reviewer', leaves: { ...ON, instructionsAtSubagentStart: false } }))
      .toEqual({ context: PROJECT_LINE, parts: [{ kind: 'project' }], skipped: ['instructions:off'], kind: 'cortex:code-reviewer' });
    // The session-start surface is a different switch and stays on.
    expect((await forSession(db, { leaves: { ...ON, instructionsAtSubagentStart: false } })).parts).toEqual([{ kind: 'project' }, { kind: 'instructions' }]);
  });
});

const member = async () => {
  const e = sqliteEnv();
  const issuedAt = Date.now();
  const issued = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, issuedAt);
  e.sqlite.query(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'proj_1', ?)`).run(issuedAt);
  e.sqlite.query(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES (?, 'a', 'built-in', 1, ?)`).run(AGENT, issuedAt);
  return { e, token: issued.token };
};

describe('POST /context/prompt', () => {

  const admit = (e: ReturnType<typeof sqliteEnv>) =>
    e.sqlite.query(`INSERT OR REPLACE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', 'cortex', 1, ?, 'test')`).run(NOW);
  it('keeps one Project\'s records out of another\'s answer', async () => {
    const { e, token } = await member();
    admit(e);
    e.sqlite.query(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_2', 'proj_2', ?)`).run(NOW);
    e.sqlite.query(`INSERT INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_2', 'cortex', 1, ?, 'test')`).run(NOW);

    const one = new Request('https://s/context/prompt', { method: 'POST', headers: memberHeaders(token), body: JSON.stringify({ sessionId: 's1', promptId: 'p1', text: PLANNING_PROMPT }) });
    expect(((await (await worker.fetch(one, e.env)).json()) as Record<string, unknown>).parts).toEqual([{ kind: 'plan-nudge' }]);

    const two = new Request('https://s/context/prompt', { method: 'POST', headers: memberHeaders(token, { 'x-myco-project': 'proj_2' }), body: JSON.stringify({ sessionId: 's1', promptId: 'p1', text: PLANNING_PROMPT }) });
    expect(((await (await worker.fetch(two, e.env)).json()) as Record<string, unknown>).parts).toEqual([{ kind: 'plan-nudge' }]);

    expect(e.sqlite.query(`SELECT project_id FROM session_injections ORDER BY project_id`).all()).toEqual([{ project_id: 'proj_1' }, { project_id: 'proj_2' }]);
  });
});

describe('POST /context/session', () => {
  const post = (token: string, body: unknown) =>
    new Request('https://s/context/session', {
      method: 'POST',
      headers: memberHeaders(token),
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const answer = async (e: ReturnType<typeof sqliteEnv>, token: string, body: unknown) =>
    (await (await worker.fetch(post(token, body), e.env)).json()) as Record<string, unknown>;

  it('serves only identity on start, subagent, compact and preview when cortex is explicitly off', async () => {
    const { e, token } = await member();
    await settingsWriter(e.db).setLeaf(INSTRUCTIONS_TEMPLATE_LEAF, 'Keep the plan current.', 'mem_machine_1', NOW);
    await settingsWriter(e.db).setCapability('proj_1', 'cortex', false, 'mem_machine_1', NOW);
    for (const [body, kind] of [
      [{ sessionId: 's1', kind: 'start' }, 'cortex'],
      [{ sessionId: 's1', kind: 'subagent', agentId: 'a1' }, 'cortex:a1'],
      [{ sessionId: 's1', kind: 'compact', compaction: 1 }, 'cortex-compact:1'],
      [{ kind: 'start', preview: true }, 'cortex'],
      [{ kind: 'subagent', preview: true }, 'cortex:unknown'],
    ] as const) {
      expect(await answer(e, token, body))
        .toEqual({ persisted: true, context: projectLine('proj_1'), parts: [{ kind: 'project' }], skipped: ['capability'], startedWith: [], kind });
    }
    expect(e.sqlite.query('SELECT kind FROM session_injections').all()).toHaveLength(3);
  });
});
