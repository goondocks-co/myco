/** A search bills D1 the same rows when ten times the records match it: every window it ranks is full at both sizes. */
import { it } from 'bun:test';
import type { RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { type AdmittedProjects } from '@myco-server-worker/read/scope.js';
import { searchAcross, searchDeployment } from './helpers/search-fixture.js';
import { SEARCH_WINDOW, type SearchAnswer, type SearchOptions } from '@goondocks/myco-shared/search-types';
import { d1TwoScale, eachUnit, expectTwoScale, type CostCase, type CostRun } from './helpers/two-scale.js';

const PROJECTS = ['proj_0', 'proj_1', 'proj_2'];
/** Units of the corpus: each adds a matching spore, plan, session and turn card to the first Project. */
const SIZES = [SEARCH_WINDOW + 100, (SEARCH_WINDOW + 100) * 10] as const;
const NOW = 1_800_000_000_000;
const NAMED: AdmittedProjects = { kind: 'named', projectIds: ['proj_0', 'proj_1'] };
const envOf = (db: RelationalStore) => ({ db }) as unknown as ServerEnv;
type Ask = (db: RelationalStore, opts: SearchOptions, reader?: string) => Promise<SearchAnswer>;
const REACHES: Record<string, Ask> = {
  project: (db, opts, reader = 'member:cost') => searchDeployment(envOf(db), { projectId: 'proj_0' }, opts, reader, NOW),
  named: (db, opts, reader = 'member:cost') => searchAcross(envOf(db), NAMED, opts, reader, NOW),
};
const SHAPES: Record<string, SearchOptions> = {
  one: { query: 'cobalt', mode: 'fts' },
  spores: { query: 'cobalt', mode: 'fts', type: 'spore' },
  words: { query: 'cobalt plan', mode: 'fts' },
  anyWord: { query: 'cobalt zqxrare', mode: 'fts', match: 'any', type: 'spore' },
  /** Every match is a Codex session's, so this filter rejects the whole window. */
  rejecting: { query: 'cobalt', mode: 'fts', agent: 'claude' },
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
async function grow(db: RelationalStore, from: number, to: number) {
  await eachUnit(db, from, to, `INSERT INTO spores(project_id,id,agent_id,session_id,observation_type,status,content,agent_line,created_at)
    SELECT 'proj_0','sp-'||i,'agent','s1','gotcha','active','cobalt body '||i,CASE WHEN i%3=0 THEN 'cobalt line' END,1000000+i*1000 FROM n`);
  await eachUnit(db, from, to, `INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,title,content,content_hash,status,created_at,updated_at,token_id,received_at)
    SELECT 'proj_0','pl-'||i,'s1','e-'||i,'m','plan','cobalt plan '||i,'h','active',1000000+i*1000,1,'t',1 FROM n`);
  await eachUnit(db, from, to, `INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,agent,branch,title,holds_content)
    SELECT 'proj_0','other-'||i,'m','t',1000000+i*1000,1,'codex','main','cobalt session '||i,1 FROM n`);
  await eachUnit(db, from, to, `INSERT INTO turn_cards(project_id,session_id,turn_key,state,card,created_at)
    SELECT 'proj_0','s1','t-'||i,'carded','cobalt turn '||i,1000000+i*1000 FROM n`);
}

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
  ...Object.entries(SHAPES).map(([shape, opts]): CostCase => ({ name: `project search, ${shape}`, run: (db, at) => REACHES.project!(db, opts, `member:cost-${shape}-${at.scale}`) })),
  { name: 'named Projects search', run: (db, at) => REACHES.named!(db, SHAPES.words!, `member:cost-named-${at.scale}`) },
  ...pagedCases('project', REACHES.project!, SHAPES.one!),
];

it('a search, its later pages and a search by time cost D1 the same as the records that match grow', async () => {
  const costs = await d1TwoScale({ sizes: SIZES, setup, grow, cases });
  expectTwoScale(costs);
}, 600_000);
