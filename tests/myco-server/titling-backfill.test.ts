/**
 * The titling of imported and quiet sessions: off until switched on, newest first, inside its Deployment-wide ceiling even
 * when wakes overlap, and leaving every other session alone.
 */
import { describe, expect, it } from 'bun:test';
import type { PreparedStatement, RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import {
  backfillTitles,
  titleSession,
  titlingBackfillPolicy,
  titlingBackfillProgress,
  TITLING_BACKFILL_ACTOR,
  TITLING_BACKFILL_BATCH,
} from '@myco-server-worker/core/titling.js';
import { TITLING_TASK } from '@myco-server-worker/core/task-catalogue.js';
import { readSessionWaits } from '@myco-server-worker/read/work-holds.js';
import { takeTitleCandidates as listTitleCandidates, untitledReason, type TitleWindow } from '@myco-server-worker/db/sessions/title-work.js';
import { withHarness } from './helpers/fixtures.js';
import { runningEnv as sqliteEnv } from './helpers/running-env.js';

const NOW = 4_000_000_000_000;
const DAY = 86_400_000;
const ORIGIN = 'https://s';
const HOUR = 3_600_000;

/** The instants a wake at `now` reads candidates by, under the default idle bound and every imported session admitted. */
const windowAt = (now: number): TitleWindow => ({ now, idleBefore: now - 2 * HOUR, freshAfter: now - DAY, imported: true });

function rig() {
  const e = sqliteEnv();
  const launches: Array<{ runId: string }> = [];
  const env: ServerEnv = { ...withHarness(() => e.serverEnv, { launch: async (spec) => { launches.push(spec); } }), origin: ORIGIN, wake: async () => {} };
  const setting = (leaf: string, value: unknown) =>
    e.sqlite.run(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, ?, 'mem_1')`, [leaf, JSON.stringify(value), NOW]);
  /** The session's live document, holding `userPrompts` user prompts. */
  const documented = (project: string, id: string, userPrompts: number) =>
    e.sqlite.run(`INSERT INTO session_documents (project_id, session_id, state, generation, user_prompts, updated_at) VALUES (?, ?, 'live', 1, ?, 1)
      ON CONFLICT (project_id, session_id) DO UPDATE SET state = 'live', generation = 1, user_prompts = excluded.user_prompts`, [project, id, userPrompts]);
  /** Every transcript published as far as its legacy cursor reached. */
  const published = () => e.sqlite.run(`INSERT INTO transcript_publication (project_id, transcript_id, generation, session_id, published_offset, record_scheme, parser_version, updated_at)
    SELECT t.project_id, t.transcript_id, d.generation, t.session_id, t.parsed_offset, 'source-record-v1', 1, 1 FROM transcripts t
      JOIN session_documents d ON d.project_id = t.project_id AND d.session_id = t.session_id AND d.state = 'live' WHERE true
    ON CONFLICT (project_id, transcript_id, generation) DO UPDATE SET published_offset = excluded.published_offset`);
  /** An ended session with one inline user prompt and one transcript; by default imported and published. */
  const session = (id: string, over: { project?: string; endedAt?: number; imported?: boolean; parsed?: boolean; title?: string; material?: boolean; transcript?: boolean } = {}) => {
    const project = over.project ?? 'proj_1';
    const endedAt = over.endedAt ?? NOW - 1000;
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, started_at, ended_at, title)
                  VALUES (?, ?, 'm1', 'tok_1', ?, ?, 'claude-code', ?, ?, ?)`, [project, id, endedAt - 10_000, endedAt, endedAt - 10_000, endedAt, over.title ?? null]);
    documented(project, id, over.material === false ? 0 : 1);
    if (over.transcript !== false) {
      e.sqlite.run(`INSERT INTO transcripts (project_id, transcript_id, session_id, machine_id, size, parsed_offset, first_received_at, last_received_at, token_id, imported_at, agent)
                    VALUES (?, ?, ?, 'm1', 100, ?, ?, ?, 'tok_1', ?, 'claude-code')`, [project, `tx_${id}`, id, over.parsed === false ? 40 : 100, endedAt, endedAt, over.imported === false ? null : endedAt]);
      published();
    }
  };
  const runs = () => e.sqlite.query(`SELECT id, project_id AS projectId, status, json_extract(run_context, '$.session_id') AS sessionId, json_extract(run_context, '$.mode') AS mode, json_extract(dispatch_spec, '$.actor') AS actor
                                     FROM agent_runs WHERE task = ? ORDER BY COALESCE(queued_at, started_at), id`).all(TITLING_TASK) as Array<{ id: string; projectId: string; status: string; sessionId: string; mode: string; actor: string }>;
  const titledAt = (id: string) => (e.sqlite.query(`SELECT titled_at FROM sessions WHERE session_id = ?`).get(id) as { titled_at: number | null }).titled_at;
  const on = () => { setting('agent.scheduled_tasks_enabled', true); setting('agent.tasks', { [TITLING_TASK]: { schedule: { enabled: true } } }); };
  return { ...e, bindings: e.env, env, launches, setting, session, runs, titledAt, on, documented, published };
}

describe('the imported-session backfill', () => {
  it('dispatches nothing while scheduling is off, or while its own block is off, and leaves no claim behind', async () => {
    const r = rig();
    r.session('s1');
    expect(await titlingBackfillPolicy(r.env)).toEqual({ scheduledTasksEnabled: false, backfillEnabled: false, runsPerDay: 36, intervalSeconds: 900, runIn: ['active', 'idle'], overlap: 'queue', enabled: false });
    expect(await backfillTitles(r.env, NOW, 'idle')).toBe(0);
    r.setting('agent.scheduled_tasks_enabled', true);
    expect((await titlingBackfillPolicy(r.env)).enabled).toBe(false);
    expect(await backfillTitles(r.env, NOW, 'idle')).toBe(0);
    r.setting('agent.scheduled_tasks_enabled', false);
    r.setting('agent.tasks', { [TITLING_TASK]: { schedule: { enabled: true } } });
    expect((await titlingBackfillPolicy(r.env)).enabled).toBe(false);
    expect(await backfillTitles(r.env, NOW, 'idle')).toBe(0);
    expect(r.runs()).toEqual([]);
    expect(r.titledAt('s1')).toBeNull();
  });

  it('titles untitled imported sessions with parsed material, newest first, as a claim attributed to the backfill; every other session is left alone', async () => {
    const r = rig();
    r.on();
    r.session('older', { endedAt: NOW - 2 * DAY });
    r.session('newest', { endedAt: NOW - 1000 });
    r.session('middle', { endedAt: NOW - 3600_000, project: 'proj_2' });
    r.session('unparsed', { parsed: false });
    r.session('titled', { title: 'Already titled' });
    r.session('silent', { material: false });
    r.session('deleted');
    r.sqlite.run(`INSERT INTO session_tombstones (project_id, session_id, reason, created_at, created_by) VALUES ('proj_1', 'deleted', NULL, ?, 'mem_1')`, [NOW]);

    expect((await listTitleCandidates(r.env.db, windowAt(NOW), 10)).freshClaims.map((c) => c.sessionId)).toEqual(['newest', 'middle']);
    expect((await listTitleCandidates(r.env.db, windowAt(NOW), 10)).backlogClaims.map((c) => c.sessionId)).toEqual(['older']);
    expect(await backfillTitles(r.env, NOW, 'idle')).toBe(3);
    expect(r.runs().map((run) => [run.projectId, run.sessionId, run.mode, run.actor]).sort()).toEqual([
      ['proj_1', 'newest', 'claim', TITLING_BACKFILL_ACTOR], ['proj_1', 'older', 'claim', TITLING_BACKFILL_ACTOR], ['proj_2', 'middle', 'claim', TITLING_BACKFILL_ACTOR],
    ]);
    for (const id of ['unparsed', 'titled', 'silent', 'deleted']) expect({ id, titledAt: r.titledAt(id) }).toEqual({ id, titledAt: null });
    // A second wake inside the interval dispatches nothing; one past it finds every candidate already attempted.
    expect(await backfillTitles(r.env, NOW + 1, 'idle')).toBe(0);
    expect(await backfillTitles(r.env, NOW + 901_000, 'idle')).toBe(0);
    expect(r.runs().length).toBe(3);
  });

  it('takes a bounded page per wake, counts its ceiling across the Deployment, and reports where it stands', async () => {
    const r = rig();
    r.setting('agent.scheduled_tasks_enabled', true);
    r.setting('agent.tasks', { [TITLING_TASK]: { schedule: { enabled: true, intervalSeconds: 0, maxRunsPerDay: TITLING_BACKFILL_BATCH + 2 } } });
    for (let i = 0; i < TITLING_BACKFILL_BATCH + 4; i += 1) r.session(`s${i}`, { project: i % 2 === 0 ? 'proj_1' : 'proj_2', endedAt: NOW - i * 1000 });

    expect(await backfillTitles(r.env, NOW, 'idle')).toBe(TITLING_BACKFILL_BATCH);
    expect(await backfillTitles(r.env, NOW + 1, 'idle')).toBe(2);
    expect(await backfillTitles(r.env, NOW + 2, 'idle')).toBe(0);
    expect(await titlingBackfillProgress(r.env, NOW + 2)).toMatchObject({ enabled: true, runsPerDay: TITLING_BACKFILL_BATCH + 2, usedToday: TITLING_BACKFILL_BATCH + 2, remaining: 2, inFlight: TITLING_BACKFILL_BATCH + 2, completedToday: 0, failedToday: 0 });
    // The window rolls: a day later the same ceiling admits the rest.
    expect(await backfillTitles(r.env, NOW + DAY + 3, 'idle')).toBe(2);
    expect(await titlingBackfillProgress(r.env, NOW + DAY + 3)).toMatchObject({ usedToday: 2, remaining: 0 });
  });

  it('names why each ended session is untitled, and nothing for a titled or open one', async () => {
    const r = rig();
    const reason = (id: string) => untitledReason(r.env.db, 'proj_1', id);
    r.session('capture', { parsed: false, material: false });
    r.session('silent', { material: false, imported: false });
    r.session('unsupported', { parsed: false, material: false });
    r.sqlite.run("UPDATE transcripts SET agent='unknown-agent' WHERE session_id='unsupported'");
    r.session('failed', { parsed: false });
    r.sqlite.run("UPDATE transcript_publication SET state='failed',failure='malformed_lines' WHERE session_id='failed'");
    r.session('at-end', { material: false });
    r.sqlite.run("UPDATE transcript_publication SET state='awaiting',unfinished=1 WHERE session_id='at-end'");
    r.session('imported');
    r.session('waiting', { imported: false });
    r.session('requested-import');
    r.sqlite.run(`UPDATE sessions SET titling_requested_at = ended_at WHERE session_id = 'requested-import'`);
    r.session('flight', { imported: false });
    r.session('stopped', { imported: false });
    r.sqlite.run(`UPDATE sessions SET titling_attempts = 3 WHERE session_id = 'stopped'`);
    r.session('stopped-in-flight', { imported: false });
    r.sqlite.run(`UPDATE sessions SET titling_attempts = 3 WHERE session_id = 'stopped-in-flight'`);
    r.on();
    for (const id of ['flight', 'stopped-in-flight']) {
      r.sqlite.run(`UPDATE sessions SET titling_attempts = 0 WHERE session_id = ?`, [id]);
      await titleSession(r.env, { projectId: 'proj_1', sessionId: id, now: NOW, origin: ORIGIN });
    }
    r.sqlite.run(`UPDATE sessions SET titling_attempts = 3 WHERE session_id = 'stopped-in-flight'`);
    r.sqlite.run(`UPDATE agent_runs SET status = 'running' WHERE json_extract(run_context, '$.session_id') = 'flight'`);
    r.session('titled', { title: 'Named', imported: false });
    r.session('open', { imported: false });
    r.sqlite.run(`UPDATE sessions SET ended_at = NULL WHERE session_id = 'open'`);
    const expected: Record<string, string | null> = {
      unsupported: 'capture_unsupported', failed: 'capture_stopped', 'at-end': 'no_material',
      capture: 'capture_pending', silent: 'no_material', imported: 'imported', waiting: 'waiting', 'requested-import': 'waiting',
      flight: 'in_progress', 'stopped-in-flight': 'queued', stopped: 'stopped', titled: null, open: null, absent: null,
    };
    const answered: Record<string, string | null> = {};
    for (const id of Object.keys(expected)) answered[id] = await reason(id);
    expect(answered).toEqual(expected);
    // Which provider or key keeps titles from being written is an administrator's to read.
    const held = { reason: 'invalid', provider: { id: 'openai', label: 'OpenAI' } } as const;
    const waits = (includeSignIn: boolean) => readSessionWaits({ ...r.env, completionProvider: async () => ({ held }) } as never, { projectId: 'proj_1', sessionId: 'waiting', now: NOW, includeSignIn });
    expect(await waits(true)).toMatchObject({ untitled: 'waiting', titleHold: held });
    const member = await waits(false);
    expect(member).toMatchObject({ untitled: 'waiting', titleHold: null, titleWait: expect.stringContaining('An admin can see why') });
    expect(JSON.stringify(member)).not.toContain('OpenAI');
  });

  /**
   * A store whose statements pause where a test says: `hold(sql, kind, n)`
   * answers a promise the nth call of that kind waits on before it runs, or
   * undefined to let it through. What a wake reads and writes is unchanged;
   * only the order in which concurrent wakes reach the store is decided here.
   */
  function staged(db: RelationalStore, hold: (sql: string, kind: 'first' | 'all' | 'run', n: number) => Promise<void> | undefined): RelationalStore {
    const seen = new Map<string, number>();
    const originals = new WeakMap<PreparedStatement, { statement: PreparedStatement; sql: string }>();
    const gate = (sql: string, kind: 'first' | 'all' | 'run'): Promise<void> | undefined => {
      const key = `${kind}:${sql}`;
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      return hold(sql, kind, n);
    };
    const wrap = (statement: PreparedStatement, sql: string): PreparedStatement => {
      const wrapped: PreparedStatement = {
        bind: (...values) => wrap(statement.bind(...values), sql),
        first: async <T,>() => { await gate(sql, 'first'); return statement.first<T>(); },
        all: async <T,>() => { await gate(sql, 'all'); return statement.all<T>(); },
        run: async () => { await gate(sql, 'run'); return statement.run(); },
      };
      originals.set(wrapped, { statement, sql });
      return wrapped;
    };
    return {
      ...db, prepare: sql => wrap(db.prepare(sql), sql),
      batch: async statements => {
        const captured = statements.map(statement => originals.get(statement));
        for (const entry of captured) if (entry !== undefined) await gate(entry.sql, 'run');
        return db.batch(statements.map((statement, index) => captured[index]?.statement ?? statement));
      },
    };
  }

  const isCeilingCount = (sql: string) => sql.includes('MIN(at) AS pivot') && sql.includes("status != 'skipped'");
  const isRunInsert = (sql: string) => sql.startsWith('INSERT INTO agent_runs');

  it('holds a ceiling of one under three staggered wakes that each read free capacity and each select an unclaimed session', async () => {
    const wakes = 3;
    const r = rig();
    r.setting('agent.scheduled_tasks_enabled', true);
    r.setting('agent.tasks', { [TITLING_TASK]: { schedule: { enabled: true, intervalSeconds: 0, maxRunsPerDay: 1 } } });
    for (let i = 0; i < wakes + 1; i += 1) r.session(`s${i}`, { endedAt: NOW - i * 1000 });

    // Every wake reads the ceiling count before any of them writes; each later
    // candidate select waits for the previous wake's run insert, so it sees that
    // wake's claim and picks the next session.
    let counted = 0;
    let releaseCounts!: () => void;
    const allCounted = new Promise<void>((resolve) => { releaseCounts = resolve; });
    let inserts = 0;
    const insertLanded: Array<Array<() => void>> = [];
    const afterInsert = (n: number) => new Promise<void>((resolve) => { if (inserts >= n) resolve(); else (insertLanded[n] ??= []).push(resolve); });
    const env: ServerEnv = { ...r.env, db: staged(r.env.db, (sql, kind, n) => {
      if (kind === 'first' && isCeilingCount(sql)) { counted += 1; if (counted === wakes) releaseCounts(); return allCounted; }
      if (kind === 'run' && sql.startsWith('INSERT INTO session_title_work(project_id,session_id,mode,ready') && n > 1) return afterInsert(n - 1);
      if (kind === 'run' && isRunInsert(sql)) return Promise.resolve().then(() => { inserts += 1; for (const release of insertLanded[inserts] ?? []) release(); });
      return undefined;
    }) };

    const dispatched = await Promise.all(Array.from({ length: wakes }, () => backfillTitles(env, NOW, 'idle')));
    expect(dispatched.reduce((a, b) => a + b, 0)).toBe(1);
    expect(r.runs().length).toBe(1);
    // The sessions the refused wakes selected keep their attempt for a later day.
    expect(r.sqlite.query(`SELECT COUNT(*) AS n FROM sessions WHERE titled_at IS NOT NULL`).get()).toEqual({ n: 1 });
    expect((await titlingBackfillProgress(r.env, NOW + 1)).usedToday).toBe(1);
  });
});

describe('sessions that never end', () => {
  /** An open session: no `ended_at`, `prompts` user prompts spread over its last hour, and its last receipt `quietFor` ms ago. */
  function open(r: ReturnType<typeof rig>, id: string, over: { quietFor?: number; prompts?: number; title?: string; titledAt?: number; materialAt?: number; clockBehind?: number; endedAt?: number } = {}) {
    const lastReceivedAt = NOW - (over.quietFor ?? 1000);
    r.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, started_at, title, summary, titled_at, title_material_at, ended_at)
                  VALUES ('proj_1', ?, 'm1', 'tok_1', ?, ?, 'codex', ?, ?, ?, ?, ?, ?)`,
      [id, lastReceivedAt - 2 * DAY, lastReceivedAt, lastReceivedAt - 2 * DAY, over.title ?? null, over.title === undefined ? null : 'Standing summary', over.titledAt ?? null, over.materialAt ?? null, over.endedAt ?? null]);
    const prompts = over.prompts ?? 1;
    r.documented('proj_1', id, prompts);
    // The standing title records the prompts received by the instant of its material.
    const covered = over.titledAt === undefined ? null : Array.from({ length: prompts }, (_, i) => lastReceivedAt - i * 1000).filter((at) => at <= (over.materialAt ?? over.titledAt!)).length;
    r.sqlite.run(`UPDATE session_documents SET titled_user_prompts = ? WHERE session_id = ?`, [covered, id]);
  }
  const endedAt = (r: ReturnType<typeof rig>, id: string) => (r.sqlite.query(`SELECT ended_at FROM sessions WHERE session_id = ?`).get(id) as { ended_at: number | null }).ended_at;

  it('titles an open session once its first turn has ended or it is quiet past the idle bound, and leaves its ended_at alone', async () => {
    const r = rig();
    open(r, 'at-work', { quietFor: 0 });
    r.sqlite.run(`UPDATE sessions SET last_turn_end_at = ? WHERE session_id = 'at-work'`, [NOW - 60_000]);
    open(r, 'pane-removed', { quietFor: 3 * HOUR });
    open(r, 'just-working', { quietFor: HOUR });
    r.sqlite.run(`UPDATE sessions SET first_received_at = ? WHERE session_id = 'just-working'`, [NOW - 60_000]);
    const turnEnded = (id: string, ago: number) => r.sqlite.run(`UPDATE sessions SET last_turn_end_at = ? WHERE session_id = ?`, [NOW - ago, id]);
    open(r, 'just-answered', { quietFor: 0 });
    r.sqlite.run(`UPDATE sessions SET first_received_at = ? WHERE session_id = 'just-answered'`, [NOW - 60_000]);
    turnEnded('just-answered', 1000);
    // A reply still being written, and bytes not published yet, hold a title back only once the turn has ended.
    for (const id of ['mid-reply', 'later-reply', 'reply-cut']) {
      open(r, id, { quietFor: 0 });
      r.sqlite.run(`INSERT INTO transcripts (project_id, transcript_id, session_id, machine_id, size, parsed_offset, first_received_at, last_received_at, token_id, agent)
                    VALUES ('proj_1', ?, ?, 'm1', 100, 100, ?, ?, 'tok_1', 'codex')`, [`tx_${id}`, id, NOW, NOW]);
    }
    r.published();
    r.sqlite.run(`UPDATE transcript_publication SET reply_unfinished = 1, published_offset = 40`);
    for (const id of ['later-reply', 'reply-cut']) turnEnded(id, 60_000);
    r.sqlite.run(`UPDATE sessions SET working_since = ? WHERE session_id = 'later-reply'`, [NOW - 1000]);
    for (const [id, age] of [['titled-long-ago', 5 * HOUR], ['titled-lately', HOUR]] as const) {
      open(r, id, { quietFor: 0, title: 'Standing', titledAt: NOW - age });
      r.sqlite.run(`UPDATE session_documents SET title_tracking = 1, open_turn_key = 'turn_2' WHERE session_id = ?`, [id]);
    }
    expect(await backfillTitles(r.env, NOW, 'idle')).toBe(5);
    expect(r.runs().map((run) => [run.sessionId, run.mode, run.actor]).sort()).toEqual([
      ['at-work', 'claim', TITLING_BACKFILL_ACTOR], ['later-reply', 'claim', TITLING_BACKFILL_ACTOR], ['mid-reply', 'claim', TITLING_BACKFILL_ACTOR], ['pane-removed', 'claim', TITLING_BACKFILL_ACTOR], ['titled-long-ago', 'refresh', TITLING_BACKFILL_ACTOR]]);
    expect(r.titledAt('pane-removed')).toBe(NOW);
    expect(endedAt(r, 'pane-removed')).toBeNull();
    expect(r.titledAt('just-working')).toBeNull();
  });
});
