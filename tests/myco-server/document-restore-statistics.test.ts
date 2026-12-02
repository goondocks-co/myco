import { afterAll, expect, test } from 'bun:test';
import { backupArtifact, createBackup } from '@myco-server-worker/core/backup.js';
import { restoreThroughJob, shareBlobs } from './helpers/restore-through-job.js';
import { documentFileStores } from './helpers/document-stores.js';
import { memoryBlobStore, uuid as u } from './helpers/fixtures.js';
import { publishTurnStatisticsFixtures, storeEnv, turnStatisticsView, viewDifferences } from './helpers/turn-statistics-fixtures.js';

const stores = documentFileStores(2);
afterAll(() => stores.close());

const READ_AT = Date.now();
const TRANSCRIPT_TURN = '0cb4caf2-29d0-5d5c-8f90-d6ead5caf937';
const lostActivity = (session: string, owner: string, calls: string[]) => ['', ...calls].map(call => `session_turn_entries.${session}|${owner}|myco_activity|${call}: lost`);
const calls = (from: number, count: number) => Array.from({ length: count }, (_, index) => u(from + index));
const listedTurn = (session: string, row: number, changes: string[]) =>
  [`turn_list.${session}.${row}`, `myco_sessions.${session}.turns.rows.${row}`].flatMap(path => changes.map(change => `${path}.${change}`));

/** What a portable round trip into an empty Deployment changes, per fixture session: the rows it loses or moves and what the readers then answer. */
const PORTABLE_ROUND_TRIP_DIFFERENCES: Record<string, string[]> = {
  activity: [...lostActivity('activity', u(100), calls(101, 4)), `turn_detail.activity|${u(100)}.tools.mycoActivity.calls: 4 → 0 items`],
  overflow: [...lostActivity('overflow', u(200), calls(201, 16)),
    `turn_detail.overflow|${u(200)}.tools.mycoActivity.calls: 16 → 0 items`, `turn_detail.overflow|${u(200)}.tools.mycoActivity.overflow: 4 → 0`],
  'late-failure': [`session_turn_entries.late-failure|${u(300)}|call|${u(301)}.text.edited: 1 → 0 items`, `session_turn_entries.late-failure|${u(300)}|file|src/late.ts: lost`,
    `session_turn_totals.late-failure|${u(300)}.files: 1 → 0`, `session_prompts.late-failure|${u(300)}.tool_rollup.filesEdited: 1 → 0`,
    `session_prompts.late-failure|${u(300)}.tool_revision: 2 → 1`, `session_pages.late-failure|${u(300)}|0.bytes: 5391 → 5327`,
    'session_paths.late-failure|src/late.ts.last_at: 1300 → 1200', 'session_edit_paths.late-failure|src/late.ts: lost',
    `turn_detail.late-failure|${u(300)}.tools.files: 1 → 0 items`, ...listedTurn('late-failure', 0, ['toolRollup.filesEdited: 1 → 0']),
    ...['titleCoverage.lastTurnRevision: 2 → 1', 'fileEdits.observed: 1 → 0', 'filesEdited: 1 → 0', 'observedFilesEdited: 1 → 0'].map(change => `myco_sessions.late-failure.${change}`)],
  'early-failure': [`session_prompts.early-failure|${u(400)}.tool_revision: 2 → 1`, 'session_paths.early-failure|src/early.ts.last_at: 1300 → 1200',
    'myco_sessions.early-failure.titleCoverage.lastTurnRevision: 2 → 1'],
  owners: [...lostActivity('owners', u(500), [u(501)]), `turn_detail.owners|${u(500)}.tools.mycoActivity.calls: 1 → 0 items`,
    ...['file|src/owner.ts', 'named|src/owner.ts', 'tool|Edit'].map(row => `session_turn_entries.owners|${u(503)}|${row}: added`),
    `session_turn_totals.owners|${u(503)}.files: 0 → 1`, `session_turn_totals.owners|${u(503)}.named: 0 → 1`, `session_prompts.owners|${u(502)}.turn_key: null → "${u(503)}"`,
    ...['tools: 0 → 1', 'children: 0 → 1', 'input_hash: "7fb1a665da6c98084c288722e1215d87891e0db72135496c2588610a7314490c" → "093da781fad8306dd7a713fd981c543e6b396a3d5ec4aa2a44bb0db260cba855"',
      'input_chars: 68 → 167', 'files_named: 0 → 1', 'tool_rollup.tools: 0 → 1 items', 'tool_rollup.filesEdited: 0 → 1', 'tool_state.total: 0 → 1', 'source_bytes: 157 → 564',
    ].map(change => `session_prompts.owners|${u(503)}.${change}`),
    'session_pages.owners||0: lost', `session_pages.owners|${u(503)}|0.records: 1 → 3`, `session_pages.owners|${u(503)}|0.bytes: 496 → 1682`,
    `session_paths.owners|src/owner.ts.last_turn: null → "${u(503)}"`, `turn_detail.owners|${u(502)}.prompt.locator.owner: "" → "${u(503)}"`,
    ...['metrics.tools: 0 → 1 items', 'tools.total: 0 → 1', 'tools.files: 0 → 1 items', 'tools.filesNamed: 0 → 1', 'tools.byTool: 0 → 1 items',
      'toolCounts.total: 0 → 1', 'toolCounts.shown: 0 → 1', 'children: 0 → 1 items'].map(change => `turn_detail.owners|${u(503)}.${change}`),
    ...listedTurn('owners', 1, ['toolCallCount: 0 → 1', 'childCount: 0 → 1', 'toolRollup.tools: 0 → 1 items', 'toolRollup.filesEdited: 0 → 1'])],
  'outcome-first': [`session_prompts.outcome-first|${u(600)}.tool_rollup.lastRecordAt: 2000 → 1500`, `session_prompts.outcome-first|${u(600)}.tool_state.last: 2000 → 1500`,
    `session_prompts.outcome-first|${u(600)}.tool_revision: 2 → 1`, 'myco_sessions.outcome-first.titleCoverage.lastTurnRevision: 2 → 1',
    ...listedTurn('outcome-first', 0, ['toolRollup.lastRecordAt: 2000 → 1500'])],
  transcript: [...lostActivity('transcript', TRANSCRIPT_TURN, ['18c3c640-44cf-51e3-b29d-0a636f3557db', 'aead685d-b089-5818-9abb-94d861b08c01']),
    `turn_detail.transcript|${TRANSCRIPT_TURN}.tools.mycoActivity.calls: 2 → 0 items`],
};

/** Differences grouped by the session each names, each group sorted. */
const byFixture = (differences: string[]) => [...differences].sort().reduce<Record<string, string[]>>((groups, difference) =>
  ({ ...groups, [difference.split('.')[1]!.split('|')[0]!]: [...groups[difference.split('.')[1]!.split('|')[0]!] ?? [], difference] }), {});

test('a portable backup restored into an empty Deployment reproduces its turn statistics and turn readers except the listed differences', async () => {
  const sources = new Map<string, { text: string; blobs: ReturnType<typeof memoryBlobStore>; rows: Record<string, unknown>[]; view: unknown }>();
  await stores(async (db, name) => {
    const blobs = memoryBlobStore();
    const env = await publishTurnStatisticsFixtures(db, blobs);
    const backup = await createBackup(db, blobs, { producer: 'test', now: Date.now() });
    sources.set(name, { text: (await backupArtifact(db, blobs, backup.id))!.text, blobs, rows: (await db.prepare('SELECT * FROM blobs').all<Record<string, unknown>>()).results,
      view: await turnStatisticsView(env, 'project', READ_AT) });
  });
  const restored: Record<string, unknown> = {};
  await stores(async (db, name) => {
    const source = sources.get(name)!, blobs = memoryBlobStore();
    await shareBlobs(db, blobs, source, 99_000);
    await restoreThroughJob(db, { text: source.text, blobs, allowForeignLineage: true, authorization: { kind: 'recovery' } });
    restored[name] = byFixture(viewDifferences(source.view, await turnStatisticsView(storeEnv(db, blobs), 'project', READ_AT)));
  });
  expect(restored).toEqual(Object.fromEntries([...sources.keys()].map(name => [name, byFixture(Object.values(PORTABLE_ROUND_TRIP_DIFFERENCES).flat())])));
}, 240_000);
