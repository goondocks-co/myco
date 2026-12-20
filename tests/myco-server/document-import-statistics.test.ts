import { afterAll, expect, test } from 'bun:test';
import { backupArtifact, createBackup } from '@myco-server-worker/core/backup.js';
import { restoreThroughJob, shareBlobs } from './helpers/restore-through-job.js';
import { captureDocumentSession, documentFileStores } from './helpers/document-stores.js';
import { getRun } from '@myco-server-worker/db/runs/lifecycle.js';
import { pruneTerminalRuns } from '@myco-server-worker/db/runs/retention.js';
import { sessionOutcome } from '@myco-server-worker/db/runs/reads.js';
import { memoryBlobStore, uuid as u } from './helpers/fixtures.js';
import { publishTurnStatisticsFixtures, storeEnv, turnStatisticsView, viewDifferences } from './helpers/turn-statistics-fixtures.js';

const stores = documentFileStores(6);
afterAll(() => stores.close());

const READ_AT = Date.now();
const TRANSCRIPT_TURN = '0cb4caf2-29d0-5d5c-8f90-d6ead5caf937';
const lostActivity = (session: string, owner: string, calls: string[]) => ['', ...calls].map(call => `session_turn_entries.${session}|${owner}|myco_activity|${call}: lost`);
const calls = (from: number, count: number) => Array.from({ length: count }, (_, index) => u(from + index));
const listedTurn = (session: string, row: number, changes: string[]) =>
  [`turn_list.${session}.${row}`, `myco_sessions.${session}.turns.rows.${row}`].flatMap(path => changes.map(change => `${path}.${change}`));

type NoteClass = 'rebuilt' | 'mycoCalls' | 'moved' | 'failedEdits';

/**
 * What an import of an export into an empty server changes, per fixture session, each difference under the class of the
 * import outcome that names it: Myco calls without their per-turn record, records placed in another turn, failed large
 * writes no longer counted as edits, and what rebuilding a session's turns from its records recounts.
 */
const IMPORT_DIFFERENCES: Record<string, Partial<Record<NoteClass, string[]>>> = {
  activity: { mycoCalls: [...lostActivity('activity', u(100), calls(101, 4)), `turn_detail.activity|${u(100)}.tools.mycoActivity.calls: 4 → 0 items`] },
  overflow: { mycoCalls: [...lostActivity('overflow', u(200), calls(201, 16)),
    `turn_detail.overflow|${u(200)}.tools.mycoActivity.calls: 16 → 0 items`, `turn_detail.overflow|${u(200)}.tools.mycoActivity.overflow: 4 → 0`] },
  'late-failure': {
    failedEdits: [`session_turn_entries.late-failure|${u(300)}|call|${u(301)}.text.edited: 1 → 0 items`, `session_turn_entries.late-failure|${u(300)}|file|src/late.ts: lost`,
      `session_turn_totals.late-failure|${u(300)}.files: 1 → 0`, `session_prompts.late-failure|${u(300)}.tool_rollup.filesEdited: 1 → 0`,
      `session_pages.late-failure|${u(300)}|0.bytes: 5391 → 5327`, 'session_edit_paths.late-failure|src/late.ts: lost',
      `turn_detail.late-failure|${u(300)}.tools.files: 1 → 0 items`, ...listedTurn('late-failure', 0, ['toolRollup.filesEdited: 1 → 0']),
      ...['fileEdits.observed: 1 → 0', 'filesEdited: 1 → 0', 'observedFilesEdited: 1 → 0'].map(change => `myco_sessions.late-failure.${change}`)],
    rebuilt: [`session_prompts.late-failure|${u(300)}.tool_revision: 2 → 1`, 'session_paths.late-failure|src/late.ts.last_at: 1300 → 1200',
      'myco_sessions.late-failure.titleCoverage.lastTurnRevision: 2 → 1'],
  },
  'early-failure': { rebuilt: [`session_prompts.early-failure|${u(400)}.tool_revision: 2 → 1`, 'session_paths.early-failure|src/early.ts.last_at: 1300 → 1200',
    'myco_sessions.early-failure.titleCoverage.lastTurnRevision: 2 → 1'] },
  owners: {
    mycoCalls: [...lostActivity('owners', u(500), [u(501)]), `turn_detail.owners|${u(500)}.tools.mycoActivity.calls: 1 → 0 items`],
    moved: [...['file|src/owner.ts', 'named|src/owner.ts', 'tool|Edit'].map(row => `session_turn_entries.owners|${u(503)}|${row}: added`),
      `session_turn_totals.owners|${u(503)}.files: 0 → 1`, `session_turn_totals.owners|${u(503)}.named: 0 → 1`, `session_prompts.owners|${u(502)}.turn_key: null → "${u(503)}"`,
      ...['tools: 0 → 1', 'children: 0 → 1', 'input_hash: "7fb1a665da6c98084c288722e1215d87891e0db72135496c2588610a7314490c" → "093da781fad8306dd7a713fd981c543e6b396a3d5ec4aa2a44bb0db260cba855"',
        'input_chars: 68 → 167', 'files_named: 0 → 1', 'tool_rollup.tools: 0 → 1 items', 'tool_rollup.filesEdited: 0 → 1', 'tool_state.total: 0 → 1', 'source_bytes: 157 → 564',
      ].map(change => `session_prompts.owners|${u(503)}.${change}`),
      'session_pages.owners||0: lost', `session_pages.owners|${u(503)}|0.records: 1 → 3`, `session_pages.owners|${u(503)}|0.bytes: 496 → 1682`,
      `session_paths.owners|src/owner.ts.last_turn: null → "${u(503)}"`, `turn_detail.owners|${u(502)}.prompt.locator.owner: "" → "${u(503)}"`,
      ...['metrics.durationMs: null → 0', 'metrics.tools: 0 → 1 items', 'tools.total: 0 → 1', 'tools.files: 0 → 1 items', 'tools.filesNamed: 0 → 1', 'tools.byTool: 0 → 1 items',
        'toolCounts.total: 0 → 1', 'toolCounts.shown: 0 → 1', 'children: 0 → 1 items'].map(change => `turn_detail.owners|${u(503)}.${change}`),
      ...listedTurn('owners', 1, ['toolCallCount: 0 → 1', 'childCount: 0 → 1', 'toolRollup.tools: 0 → 1 items', 'toolRollup.filesEdited: 0 → 1']), 'myco_sessions.owners.unplacedToolCalls: 1 → 0'],
  },
  'outcome-first': { rebuilt: [`session_prompts.outcome-first|${u(600)}.tool_rollup.lastRecordAt: 2000 → 1500`, `session_prompts.outcome-first|${u(600)}.tool_state.last: 2000 → 1500`,
    `session_prompts.outcome-first|${u(600)}.tool_revision: 2 → 1`, 'myco_sessions.outcome-first.titleCoverage.lastTurnRevision: 2 → 1',
    ...listedTurn('outcome-first', 0, ['toolRollup.lastRecordAt: 2000 → 1500'])] },
  transcript: { mycoCalls: [...lostActivity('transcript', TRANSCRIPT_TURN, ['18c3c640-44cf-51e3-b29d-0a636f3557db', 'aead685d-b089-5818-9abb-94d861b08c01']),
    `turn_detail.transcript|${TRANSCRIPT_TURN}.tools.mycoActivity.calls: 2 → 0 items`] },
};
/** Each fixture's import note counts: Myco calls without their per-turn record, records in another turn, failed large writes. */
const NOTE_COUNTS = { activity: [4, 0, 0], overflow: [20, 0, 0], 'late-failure': [0, 0, 1], 'early-failure': [0, 0, 0], owners: [1, 2, 0], 'outcome-first': [0, 0, 0], transcript: [2, 0, 0] };

/** Differences grouped by the session each names, each group sorted. */
const byFixture = (differences: string[]) => [...differences].sort().reduce<Record<string, string[]>>((groups, difference) =>
  ({ ...groups, [difference.split('.')[1]!.split('|')[0]!]: [...groups[difference.split('.')[1]!.split('|')[0]!] ?? [], difference] }), {});

test('an export imported into an empty server reproduces its turn statistics and turn readers except the differences its outcome names, and importing it again claims nothing', async () => {
  const sources = new Map<string, { text: string; blobs: ReturnType<typeof memoryBlobStore>; rows: Record<string, unknown>[]; view: unknown }>();
  await stores(async (db, name) => {
    const blobs = memoryBlobStore();
    const env = await publishTurnStatisticsFixtures(db, blobs);
    const backup = await createBackup(db, blobs, { producer: 'test', now: Date.now() });
    sources.set(name, { text: (await backupArtifact(db, blobs, backup.id))!.text, blobs, rows: (await db.prepare('SELECT * FROM blobs').all<Record<string, unknown>>()).results,
      view: await turnStatisticsView(env, 'project', READ_AT) });
  });
  const imported: Record<string, unknown> = {};
  await stores(async (db, name) => {
    const source = sources.get(name)!, blobs = memoryBlobStore();
    await shareBlobs(db, blobs, source, 99_000);
    const outcome = await restoreThroughJob(db, { text: source.text, blobs, allowForeignLineage: true, authorization: { kind: 'recovery' } });
    const notes = Object.fromEntries((outcome.sessionNotes ?? []).map(note => [note.sessionId,
      { counts: [note.mycoCalls, note.moved, note.failedEdits], named: (['rebuilt', 'mycoCalls', 'moved', 'failedEdits'] as const).filter(key => key === 'rebuilt' ? note.records > 0 : note[key] > 0), said: note.words?.length }]));
    const differences = byFixture(viewDifferences(source.view, await turnStatisticsView(storeEnv(db, blobs), 'project', READ_AT)));
    const again = await restoreThroughJob(db, { text: source.text, blobs, allowForeignLineage: true, authorization: { kind: 'recovery' } });
    imported[name] = { differences, notes, again: (again.sessionNotes ?? []).filter(note => note.mycoCalls + note.moved + note.failedEdits > 0) };
  });
  const differences = byFixture(Object.values(IMPORT_DIFFERENCES).flatMap(classes => Object.values(classes).flat()));
  const notes = Object.fromEntries(Object.entries(NOTE_COUNTS).map(([session, counts]) => {
    const named = (['rebuilt', 'mycoCalls', 'moved', 'failedEdits'] as const).filter(key => key === 'rebuilt' || IMPORT_DIFFERENCES[session]![key] !== undefined);
    return [session, { counts, named, said: named.length }];
  }));
  expect(imported).toEqual(Object.fromEntries([...sources.keys()].map(name => [name, { differences, notes, again: [] }])));
}, 240_000);

test('an imported retiring run stays hidden and bounded retirement finishes outside the retention window', async () => {
  const exports = new Map<string, string>();
  const run = 'retiring';
  const scope = { projectId: 'project' };
  const now = Date.now();
  await stores(async (db, name) => {
    await db.prepare("INSERT INTO agents (id,name,source,enabled,created_at) VALUES ('test','test','built-in',1,1)").run();
    await captureDocumentSession(db);
    await db.prepare(`INSERT INTO agent_runs (project_id,id,agent_id,task,status,started_at,completed_at,instruction,resumable,run_context)
      VALUES ('project',?,'test','extract-curate','completed',1,2,'inline',0,'{"session_id":"session"}')`).bind(run).run();
    await db.prepare(`INSERT INTO agent_run_events (project_id,run_id,event_type,recorded_at)
      VALUES ('project',?,'run_tool',1),('project',?,'run_tool',2)`).bind(run, run).run();
    expect(await pruneTerminalRuns(db, now, 1, 1, now), name).toBe(0);
    const blobs = memoryBlobStore(), backup = await createBackup(db, blobs, { producer: 'test', now });
    exports.set(name, (await backupArtifact(db, blobs, backup.id))!.text);
  });
  await stores(async (db, name) => {
    await restoreThroughJob(db, { text: exports.get(name)!, allowForeignLineage: true, now });
    expect(await getRun(db, scope, run), name).toBeNull();
    expect((await sessionOutcome(db, scope, 'session')).runs, name).toEqual([]);
    expect(await db.prepare('SELECT event_type FROM agent_run_events WHERE project_id=? AND run_id=?').bind(scope.projectId, run).all(), name)
      .toMatchObject({ results: [{ event_type: 'run_tool' }] });
    expect(await pruneTerminalRuns(db, 0, 1, 1, now), name).toBe(1);
  });
}, 240_000);

test('an import reports the publication work it re-queued and the history it left out', async () => {
  const exports = new Map<string, string>();
  const now = Date.now();
  const publication = (db: Parameters<typeof captureDocumentSession>[0]) => db.prepare(
    'SELECT event_id, failure, retry_at, retry_cause FROM publish_queue WHERE project_id=? AND session_id=? ORDER BY event_id',
  ).bind('project', 'queue').all<{ event_id: string; failure: string | null; retry_at: number; retry_cause: string | null }>();
  await stores(async (db, name) => {
    await captureDocumentSession(db, 'project', 'queue');
    await captureDocumentSession(db, 'project', 'parsed', { parsedMaterial: true, idOffset: 100 });
    await db.prepare('DELETE FROM publish_queue WHERE project_id=? AND event_id=?').bind('project', u(2)).run();
    await db.prepare("UPDATE publish_queue SET failure='unreadable' WHERE project_id=? AND event_id=?").bind('project', u(3)).run();
    await db.prepare('UPDATE publish_queue SET retry_at=?,retry_cause=? WHERE project_id=? AND event_id=?')
      .bind(now, '{"kind":"read"}', 'project', u(4)).run();
    expect((await publication(db)).results.slice(0, 2), name).toMatchObject([{ event_id: u(3), failure: 'unreadable' }, { event_id: u(4), retry_at: now }]);
    const blobs = memoryBlobStore(), backup = await createBackup(db, blobs, { producer: 'test', now });
    exports.set(name, (await backupArtifact(db, blobs, backup.id))!.text);
  });
  await stores(async (db, name) => {
    const options = { text: exports.get(name)!, allowForeignLineage: true, now };
    await db.prepare("INSERT INTO publish_queue(project_id,session_id,rank,created_at,event_id) VALUES('project','queue',0,1000,?)").bind(u(2)).run();
    const first = await restoreThroughJob(db, options);
    expect(await db.prepare("SELECT event_id FROM publish_queue WHERE session_id='parsed'").first(), name).toBeNull();
    const { results: queued } = await publication(db);
    expect(queued, name).toEqual([u(2), u(3), u(4), u(5)].map(event_id => ({ event_id, failure: null, retry_at: 0, retry_cause: null })));
    expect(first, name).toMatchObject({ publicationRequeued: queued.length, publicationNote: expect.stringContaining('Earlier publication failure and retry history is not carried.') });
    expect((await restoreThroughJob(db, options)).publicationRequeued, name).toBe(0);
  });
}, 240_000);
