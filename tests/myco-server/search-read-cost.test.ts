/**
 * A search bills D1 the same rows when ten times the records match it: every window it ranks is full at both sizes, in a
 * Project's search and across Projects, for every shape a caller asks, its later pages, a search by time, the backlog it
 * reports, and a write it indexes. And D1 answers the widest search a caller may ask.
 */
import { expect, it } from 'bun:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import type { RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { MAX_NAMED_PROJECTS, type AdmittedProjects } from '@myco-server-worker/read/scope.js';
import { sporesSharingWords } from '@myco-server-worker/core/search.js';
import { searchAcross, searchDeployment } from './helpers/search-fixture.js';
import { pendingSearchBlobs, searchBacklog } from '@myco-server-worker/db/search/blob-index.js';
import { SEARCH_WINDOW, SEARCH_MAX_LIMIT, SEARCH_MAX_TERMS, SEARCH_WORD_CEILING, type SearchAnswer, type SearchOptions } from '@goondocks/myco-shared/search-types';
import { SEARCH_WINDOWS_PER_READER } from '@myco-server-worker/db/search/result-windows.js';
import { createProject } from '@myco-server-worker/db/storage/projects.js';
import { reconcileSearchIndex } from '@myco-server-worker/core/search-index.js';
import { memoryBlobStore } from './helpers/fixtures.js';
import { schemaD1Root } from './helpers/schema-template.js';
import { sqliteBudgetMeter, type MeterStatement } from './helpers/budget-meter.js';
import { withDocumentStores } from './helpers/document-stores.js';
import { measuredStore } from './helpers/read-budget.js';
import { d1TwoScale, eachUnit, expectTwoScale, type CostCase, type CostRun } from './helpers/two-scale.js';

const PROJECTS = ['proj_0', 'proj_1', 'proj_2'];
/** Units of the corpus: each adds a matching spore, plan, session and turn card to the first Project. */
const SIZES = [SEARCH_WINDOW + 100, (SEARCH_WINDOW + 100) * 10] as const;
const NOW = 1_800_000_000_000;
const ALL: AdmittedProjects = { kind: 'mine', memberId: 'cost' };
const NAMED: AdmittedProjects = { kind: 'named', projectIds: ['proj_0', 'proj_1'] };
const envOf = (db: RelationalStore) => ({ db }) as unknown as ServerEnv;
type Ask = (db: RelationalStore, opts: SearchOptions, reader?: string) => Promise<SearchAnswer>;
const REACHES: Record<string, Ask> = {
  project: (db, opts, reader = 'member:cost') => searchDeployment(envOf(db), { projectId: 'proj_0' }, opts, reader, NOW),
  all: (db, opts, reader = 'member:cost') => searchAcross(envOf(db), ALL, opts, reader, NOW),
  named: (db, opts, reader = 'member:cost') => searchAcross(envOf(db), NAMED, opts, reader, NOW),
};
const SHAPES: Record<string, SearchOptions> = {
  one: { query: 'cobalt', mode: 'fts' },
  spores: { query: 'cobalt', mode: 'fts', type: 'spore' },
  words: { query: 'cobalt plan', mode: 'fts' },
  plansRare: { query: 'cobalt zqxrare', mode: 'fts', type: 'plan' },
  plansCommon: { query: 'cobalt plan', mode: 'fts', type: 'plan' },
  filtered: { query: 'cobalt', mode: 'fts', status: 'active', observation_type: 'gotcha', since: 1, until: 2_000_000_000 },
  session: { query: 'cobalt', mode: 'fts', session_id: 's1' },
  released: { query: 'cobalt', mode: 'fts', release_state: 'released', release_confidence: 'high' },
  longQuestion: { query: Array.from({ length: SEARCH_MAX_TERMS + 1 }, (_, i) => `term${i}`).join(' '), mode: 'fts', match: 'any', type: 'spore' },
  anyWord: { query: 'cobalt zqxrare', mode: 'fts', match: 'any', type: 'spore' },
  /** Every match is a Codex session's, so this filter rejects the whole window. */
  rejecting: { query: 'cobalt', mode: 'fts', agent: 'claude' },
  rejectingByTime: { query: 'cobalt', mode: 'fts', type: 'spore', order: 'time', branch: 'other' },
};

async function setup(db: RelationalStore) {
  await db.prepare("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('agent','agent','built-in',1,1)").run();
  for (const project of PROJECTS) {
    await db.prepare('INSERT INTO projects(project_id,name,created_at) VALUES(?,?,1)').bind(project, project).run();
    await db.prepare(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,agent,branch,title,holds_content)
      VALUES(?,'s1','m','t',1,1,'codex','main','cobalt session',1)`).bind(project).run();
    await db.prepare(`INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,title,content,content_hash,status,created_at,updated_at,token_id,received_at)
      VALUES(?,'rare','s1','e','m','plan','cobalt plan zqxrare','h','active',1000,1000,'t',1)`).bind(project).run();
  }
}

/** Each unit is a matching spore (every third with the word in its line), plan, titled session and turn card of the first Project. */
async function grow(db: RelationalStore, from: number, to: number, words = '') {
  const extra = words ? `|| ?3 || CASE WHEN i < ${SEARCH_WORD_CEILING} THEN ' island' ELSE '' END` : '';
  const binds = words ? [` ${words}`] : [];
  await eachUnit(db, from, to, `INSERT INTO spores(project_id,id,agent_id,session_id,observation_type,status,content,agent_line,created_at)
    SELECT 'proj_0','sp-'||i,'agent','s1','gotcha','active','cobalt body '||i${extra},CASE WHEN i%3=0 THEN 'cobalt line' END,1000000+i*1000 FROM n`, ...binds);
  await eachUnit(db, from, to, `INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,title,content,content_hash,status,created_at,updated_at,token_id,received_at)
    SELECT 'proj_0','pl-'||i,'s1','e-'||i,'m','plan','cobalt plan '||i${extra},'h','active',1000000+i*1000,1,'t',1 FROM n`, ...binds);
  await eachUnit(db, from, to, `INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,agent,branch,title,holds_content)
    SELECT 'proj_0','other-'||i,'m','t',1000000+i*1000,1,'codex','main','cobalt session '||i${extra},1 FROM n`, ...binds);
  await eachUnit(db, from, to, `INSERT INTO turn_cards(project_id,session_id,turn_key,state,card,created_at)
    SELECT 'proj_0','s1','t-'||i,'carded','cobalt turn '||i${extra},1000000+i*1000 FROM n`, ...binds);
}

it('long questions stay within twice the statements and 4.2 times the reads of short ones, with no extra statements for older plans', async () => {
  const meter = sqliteBudgetMeter();
  try {
    await withDocumentStores(async (store, target, sqlite) => {
      await setup(store);
      const words = Array.from({ length: SEARCH_MAX_TERMS - 1 }, (_, i) => `coast${i}`).join(' ');
      const cost = async (query: string, page: 'first' | 'older plans' = 'first') => {
        const measured = sqlite ? undefined : measuredStore(store as never);
        const source = measured?.db ?? store;
        const statements: MeterStatement[] = [];
        const db: RelationalStore = { prepare: sql => source.prepare(sql), batch: batch => {
          statements.push(...batch as unknown as MeterStatement[]);
          return source.batch(batch);
        } };
        const opts: SearchOptions = page === 'first' ? { query, mode: 'fts', match: 'any' }
          : { query, mode: 'fts', match: 'all', type: 'plan', limit: SEARCH_MAX_LIMIT };
        let answer = await REACHES.project!(db, opts);
        if (page === 'older plans') {
          const horizon = answer.coverage.horizon!;
          for (let n = 0; n < SEARCH_WINDOW && answer.coverage.horizon === horizon; n += SEARCH_MAX_LIMIT) {
            expect(answer.nextCursor).toBeTruthy();
            statements.length = 0;
            answer = await REACHES.project!(db, { ...opts, cursor: answer.nextCursor! });
          }
          expect(answer.coverage.horizon!).toBeLessThan(horizon);
        }
        expect(answer.hits.length).toBeGreaterThan(0);
        return { statements: statements.length, reads: () => sqlite ? meter.reads(sqlite, statements) : measured!.reads() };
      };
      let from = 0;
      for (const size of [SEARCH_WINDOW, SEARCH_WINDOW * 4]) {
        await grow(store, from, size, words);
        from = size;
        const short = await cost('coast0 coast1 island');
        const long = await cost(`${words} island`);
        expect(long.statements, target).toBeLessThanOrEqual(short.statements * 2);
        expect(long.reads(), target).toBeLessThanOrEqual(short.reads() * 4.2);
      }
      const older = await cost('coast0 coast1', 'older plans');
      expect((await cost(words, 'older plans')).statements, target).toBeLessThanOrEqual(older.statements);
    });
  } finally { meter.close(); }
}, 60_000);

/**
 * The second page stores its ranking; the pages that follow read it. Each size reads as a
 * reader of its own, so the rankings one reader holds (at most `SEARCH_WINDOWS_PER_READER`) are the same at both.
 */
function pagedCases(reach: string, ask: Ask, opts: SearchOptions): CostCase[] {
  const cursors: Record<number, string | null> = {};
  const next = (at: CostRun, answer: { nextCursor: string | null }) => { cursors[at.scale] = answer.nextCursor; };
  const page = (at: CostRun) => ({ ...opts, limit: 20, ...(cursors[at.scale] ? { cursor: cursors[at.scale]! } : {}) });
  const reader = (at: CostRun) => `member:cost-${reach}-${at.scale}`;
  return [
    { name: `${reach} search, first page`, run: async (db, at) => { cursors[at.scale] = null; next(at, await ask(db, page(at), reader(at))); } },
    { name: `${reach} search, second page`, run: async (db, at) => next(at, await ask(db, page(at), reader(at))) },
    { name: `${reach} search, third page`, run: async (db, at) => next(at, await ask(db, page(at), reader(at))) },
  ];
}

const cases: CostCase[] = [
  ...Object.entries(REACHES).flatMap(([reach, ask]) => Object.entries(SHAPES)
    .map(([shape, opts]): CostCase => ({ name: `${reach} search, ${shape}`, run: (db, at) => ask(db, opts, `member:cost-${reach}-${shape}-${at.scale}`) }))),
  ...Object.entries(REACHES).flatMap(([reach, ask]) => pagedCases(reach, ask, SHAPES.one!)),
  ...pagedCases('rejecting', REACHES.project!, SHAPES.rejecting!),
  ...pagedCases('conversation by time', REACHES.project!, { query: 'cobalt', mode: 'fts', type: 'card', session_id: 's1', order: 'time' }),
  { name: 'first pages and near-matches at reader capacity', run: async (db, at) => {
    const reader = `member:capacity-${at.scale}`;
    for (let i = 0; i < SEARCH_WINDOWS_PER_READER; i += 1) {
      const first = await REACHES.project!(at.store, { ...SHAPES.spores!, limit: 1 }, reader);
      await REACHES.project!(at.store, { ...SHAPES.spores!, limit: 1, cursor: first.nextCursor! }, reader);
    }
    at.restart();
    for (let i = 0; i < 10; i += 1) {
      await REACHES.project!(db, SHAPES.spores!, reader);
      await sporesSharingWords(envOf(db), { projectId: 'proj_0' }, ['cobalt'], { limit: 5, window: 100, now: NOW });
    }
  } },
];

it('a search, its later pages and a search by time cost D1 the same as the records that match grow, in every reach and shape', async () => {
  const costs = await d1TwoScale({ sizes: SIZES, setup, grow, cases });
  expectTwoScale(costs);
  expect(costs.at(-1)!.writes).toEqual([0, 0]);
}, 600_000);

it('fused search and its continuation stay bounded as notes and plan sections grow together', async () => {
  const hits = new Map<string, { id: string; score: number }[]>();
  let cursor: string | undefined;
  const page = async (db: RelationalStore, at: CostRun) => {
    const answer = await searchDeployment({
      ...envOf(db), embeddingProvider: async () => ({ modelKey: 'fixture', embed: async () => [1, 0] }),
      vectors: { query: async (_, { filters, topK }) => (hits.get(String(filters?.type)) ?? []).slice(0, topK),
        get: async () => [], upsert: async () => { throw new Error('read-only'); }, delete: async () => { throw new Error('read-only'); } },
    }, { projectId: 'proj_0' }, { query: 'How do we drain the cobalt queue?', limit: 20, cursor }, 'member:fused-' + at.scale, NOW);
    expect(answer.mode).toBe('semantic');
    expect(answer.hits).toHaveLength(20);
    expect(answer.nextCursor).toBeTruthy();
    cursor = answer.nextCursor!;
  };
  expectTwoScale(await d1TwoScale({
    sizes: [2000, 4000], setup,
    grow: async (db, from, to) => {
      cursor = undefined;
      await eachUnit(db, from, to, `INSERT INTO spores(project_id,id,agent_id,session_id,observation_type,status,content,created_at)
        SELECT 'proj_0','sp-'||i,'agent','s1','gotcha','active','cobalt queue '||i,1000000+i*1000 FROM n`);
      await eachUnit(db, from / 10, to / 10, `INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,title,content,content_hash,status,created_at,updated_at,token_id,received_at)
        SELECT 'proj_0','guide-'||i,'s1','e-'||i,'m','Guide','## Phase '||i||char(10)||'Drain the cobalt queue.','h','active',1000+i,1,'t',1 FROM n`);
      const blobs = memoryBlobStore();
      for (let i = from; i < to; i += 10) await reconcileSearchIndex(db, blobs, NOW);
      await db.prepare(`INSERT OR IGNORE INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at)
        SELECT project_id,'fixture',record_id,type,record_id,revision,1,0 FROM embedding_versions WHERE project_id='proj_0' AND type IN ('spore','section')`).run();
      for (const type of ['spore', 'section']) {
        const rows = await db.prepare("SELECT source_key AS id FROM search_documents WHERE project_id='proj_0' AND kind=? ORDER BY doc_id").bind(type === 'section' ? 'chunk' : type).all<{ id: string }>();
        expect(rows.results).toHaveLength(type === 'spore' ? to : to / 10);
        hits.set(type, rows.results.map(({ id }, i) => ({ id, score: 0.9 - i / 1000 })));
      }
    },
    cases: [{ name: 'fused first page', run: page }, { name: 'fused continuation', run: page }],
  }));
}, 600_000);

it('the backlog a search and Health report, and a write the index follows, cost D1 the same as the plan bodies grow', async () => {
  let edits = 0;
  expectTwoScale(await d1TwoScale({
    sizes: SIZES,
    setup,
    grow: async (db, from, to) => {
      await eachUnit(db, from, to, `INSERT INTO blobs(project_id,key,size,media_type,token_id,received_at,generation)
        SELECT 'proj_'||(i%3),printf('%064d',i),10,'text/plain','t',1000,'0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b' FROM n`);
      await eachUnit(db, from, to, `INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,title,content,blob_key,content_hash,status,created_at,updated_at,token_id,received_at)
        SELECT 'proj_'||(i%3),'spilled-'||i,'s1','e-'||i,'m','spilled',NULL,printf('%064d',i),'h','active',1000,1,'t',1 FROM n`);
      await db.prepare(`UPDATE search_blobs SET state = 'indexed' WHERE state = 'pending' AND blob_key <> printf('%064d', 0)`).run();
      await grow(db, from, to);
    },
    cases: [
      ...Object.entries({ project: 'proj_0', all: ALL, named: NAMED, deployment: undefined } as const)
        .map(([reach, scope]): CostCase => ({ name: `backlog of ${reach}`, run: (db) => pendingSearchBlobs(db, scope) })),
      { name: 'backlog for Health', run: (db) => searchBacklog(db) },
      { name: 'a spore edit', run: (db) => db.prepare("UPDATE spores SET content = ? WHERE project_id = 'proj_0' AND id = 'sp-7'").bind(`cobalt edited ${edits++}`).run() },
    ],
  }));
}, 600_000);

it('D1 answers a search naming the most Projects and words with every filter, and the page that continues it', async () => {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default { fetch() { return new Response(null); } }',
    compatibilityDate: '2026-08-01', d1Databases: ['DB'], resourcePersistencePath: await schemaD1Root() }));
  try {
    const db = await mf.getD1Database('DB') as unknown as RelationalStore;
    const most: AdmittedProjects & { kind: 'named' } = { kind: 'named', projectIds: Array.from({ length: MAX_NAMED_PROJECTS }, (_, i) => `proj_${i.toString(16).padStart(32, 'a')}`) };
    for (const projectId of most.projectIds) await createProject(db, projectId, projectId, 1);
    const opts: SearchOptions = {
      query: Array.from({ length: 256 }, (_, i) => String.fromCharCode(0x4e00 + i)).join(' ').padEnd(512, ' '), mode: 'fts', status: 'active', session_id: 's', observation_type: 'gotcha',
      since: 1, until: 2, release_state: 'released', release_confidence: 'high', agent: 'codex', branch: 'main', limit: 100,
    };
    // A card has no status and is no spore, so a conversation's search by time carries every other filter.
    const { status: _status, observation_type: _observationType, ...conversation } = opts;
    for (const answer of [
      await searchAcross(envOf(db), most, { query: opts.query, mode: 'fts', match: 'any' }, 'member:cost'),
      await searchAcross(envOf(db), ALL, { query: opts.query, mode: 'fts', match: 'any' }, 'member:cost'),
      await searchAcross(envOf(db), most, opts, 'member:cost'), await searchAcross(envOf(db), ALL, opts, 'member:cost'),
      await searchDeployment(envOf(db), { projectId: 'proj_0' }, opts, 'member:cost'),
      await searchAcross(envOf(db), most, { ...conversation, type: 'card', order: 'time' }, 'member:cost'),
      await searchDeployment(envOf(db), { projectId: 'proj_0' }, { ...opts, match: 'any' }, 'member:cost'),
    ]) expect(answer).toMatchObject({ hits: [], nextCursor: null });
  } finally { await mf.dispose(); }
}, 60_000);
