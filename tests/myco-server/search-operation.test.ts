import { afterEach, describe, expect, it } from 'bun:test';
import { NONE_CARD } from '@myco-server-worker/core/turn-cards.js';
import { renderCard } from '@goondocks/myco-shared/turn-card';
import { SEARCH_MAX_TERMS, SEARCH_QUERY_MAX_CHARS } from '@goondocks/myco-shared/search-types';
import { searchFixture, type SearchFixture } from './helpers/search-fixture.js';

const opened: SearchFixture[] = [];
afterEach(() => { for (const f of opened.splice(0)) f.sqlite.close(); });
const fixture = () => { const f = searchFixture(); opened.push(f); return f; };
const ids = (answer: { hits: { id: string }[] }) => answer.hits.map((hit) => hit.id);

describe('a word search', () => {
  it('finds every kind with its retrieve hint, keeps another Project out, and never counts its matches', async () => {
    const f = fixture();
    f.session('s1', { title: 'cobalt session' });
    f.session('empty', { title: 'cobalt empty session', holds_content: 0 });
    f.spore('sp1', 'cobalt NOT NEAR released in 1.4', { agent_line: 'cobalt cache eviction', created_at: 1000 });
    f.plan('pl1', 'cobalt cache plan body', { created_at: 5000 });
    f.card('s1', 't1', 'cobalt cache card text', { created_at: 9000 });
    f.spore('other', 'cobalt elsewhere', {}, 'search-b');
    const answer = await f.search('cobalt', { mode: 'fts' });
    expect(answer.hits.map((hit) => `${hit.type}:${hit.id}`).sort()).toEqual(['card:t1', 'plan:pl1', 'session:s1', 'spore:sp1']);
    expect(answer.hits.find((hit) => hit.type === 'spore')).toMatchObject({ observation_type: 'gotcha', retrieve: { tool: 'myco_spores', input: { op: 'get', id: 'sp1' } } });
    expect(answer.hits.find((hit) => hit.type === 'card')).toMatchObject({ session_id: 's1', prompt_id: 't1', status: 'carded' });
    expect(answer.hits.find(hit => hit.type === 'card')!.retrieve).toEqual({ tool: 'myco_sessions', input: { op: 'get', id: 's1' } });
    expect(answer).toMatchObject({ mode: 'fts', partial: false, nextCursor: null, coverage: { state: 'ready', pendingBlobs: 0, horizon: null } });
    expect(Object.keys(answer).sort()).toEqual(['asOf', 'coverage', 'hits', 'mode', 'nextCursor', 'partial', 'provider_unavailable']);
    expect(ids(await f.search('cobalt cache', { mode: 'fts' }))).toEqual(['sp1', 'pl1', 't1']);
    expect(ids(await f.search('NOT NEAR', { mode: 'fts' }))).toEqual(['sp1']);
    expect(ids(await f.search('1.4', { mode: 'fts' }))).toEqual(['sp1']);
  });

  it('labels current knowledge and explicitly requested history with source dates, agent lines and successors', async () => {
    const f = fixture();
    f.session('source', { started_at: 1000 });
    f.spore('old', 'cobalt history', { session_id: 'source', status: 'consolidated', agent_line: 'Use the current cobalt rule.', created_at: 5000, updated_at: 9000 });
    f.spore('new', 'cobalt current', { agent_line: 'Keep cobalt bounded.' });
    f.insert('resolution_events', { project_id: 'search-a', id: 'edge', agent_id: 'search-agent', spore_id: 'old', action: 'consolidate', new_spore_id: 'new', created_at: 9000 });
    f.plan('done', 'cobalt finished', { status: 'completed' });
    f.plan('working', 'cobalt work', { status: 'in_progress' });
    expect(ids(await f.search('cobalt', { mode: 'fts' })).sort()).toEqual(['new', 'working']);
    const hit = (await f.search('cobalt', { mode: 'fts', status: 'consolidated' })).hits[0];
    expect(await f.search('cobalt', { mode: 'semantic', type: 'spore', status: 'consolidated' }))
      .toMatchObject({ mode: 'fts', fallback_reason: 'history', hits: [{ id: 'old', successor_id: 'new' }] });
    expect(hit).toMatchObject({ title: 'Use the current cobalt rule.', status: 'consolidated', learned_at: new Date(1000).toISOString(), successor_id: 'new' });
    expect(ids(await f.search('cobalt', { mode: 'fts', type: 'plan', status: 'completed' }))).toEqual(['done']);
    expect(ids(await f.search('cobalt', { mode: 'fts', status: 'all' })).sort()).toEqual(['done', 'new', 'old', 'working']);
    expect(ids(await f.search('cobalt', { mode: 'semantic', status: 'all' })).sort()).toEqual(['done', 'new', 'old', 'working']);
    expect((await f.search('cobalt', { mode: 'semantic', status: 'in_progress' })).fallback_reason).not.toBe('history');
  });

  it('titles a spore with no agent line by the first prose line of its body, never its type or its structure', async () => {
    const f = fixture();
    const bodies = { heading: '## Cobalt eviction\nKeep it bounded.', blank: `${'\n'.repeat(400)}Cobalt eviction\nKeep it bounded.`,
      fence: '```ts\nconst cobalt = 1;\n```\nCobalt eviction', table: '| Cobalt | Value |\n|---|---|\n| a | b |\nCobalt eviction',
      front: '---\ntoken: cobalt-example\n---\n\n---\nCobalt eviction', code: '```\ncobalt eviction()\n```' };
    for (const [id, body] of Object.entries(bodies)) f.spore(id, body);
    const titles = Object.fromEntries((await f.search('cobalt', { mode: 'fts' })).hits.map((hit) => [hit.id, hit.title]));
    expect(titles).toEqual({ heading: 'Cobalt eviction', blank: 'Cobalt eviction', fence: 'Cobalt eviction', table: 'Cobalt eviction', front: 'Cobalt eviction', code: 'cobalt eviction()' });
  });

  it('narrows by status, type, session, agent, branch and time, and leaves out kinds a filter cannot match', async () => {
    const f = fixture();
    f.session('sa', { title: 'unrelated', agent: 'codex', branch: 'main' });
    f.session('sb', { title: 'unrelated', agent: 'claude-code', branch: 'dev' });
    f.spore('active', 'basalt', { session_id: 'sa', created_at: 2_000_000 });
    f.spore('superseded', 'basalt', { status: 'superseded', session_id: 'sb', created_at: 3_000_000 });
    f.spore('decision', 'basalt', { observation_type: 'decision', session_id: 'sb', created_at: 4_000_000 });
    f.card('sa', 'turn', 'basalt card', { created_at: 5_000_000 });
    const search = async (options: Record<string, string | number>) => ids(await f.search('basalt', { mode: 'fts', ...options })).sort();
    expect(await search({ status: 'superseded' })).toEqual(['superseded']);
    expect(await search({})).toEqual(['active', 'decision', 'turn']);
    expect(await search({ observation_type: 'decision' })).toEqual(['decision']);
    expect(await search({ session_id: 'sa' })).toEqual(['active', 'turn']);
    expect(await search({ agent: 'claude-code' })).toEqual(['decision']);
    expect(await search({ branch: 'main' })).toEqual(['active', 'turn']);
    expect(await search({ since: 3_000, until: 4_000 })).toEqual(['decision']);
  });

  it('searches rendered card values without indexing the wire grammar, and shows a harness prompt as the session shows it', async () => {
    const f = fixture();
    f.session('s1');
    f.card('s1', 'rendered', renderCard({ ...NONE_CARD('x'), asked: 'Run it', done: 'Ran the build.\nsweepbatch failed once', errors: [{ error: 'first line\nENOSPC while writing', fix: 'freed disk' }] }));
    for (const query of ['sweepbatch', 'ENOSPC']) {
      const answer = await f.search(query, { mode: 'fts', type: 'card' });
      expect(ids(answer)).toEqual(['rendered']);
      expect(answer.hits[0]!.preview).not.toContain('Myco card v1');
    }
    for (const query of ['myco', 'files', 'commands']) expect((await f.search(query, { mode: 'fts', type: 'card' })).hits).toEqual([]);
    f.sqlite.run("UPDATE sessions SET agent = 'claude-code' WHERE session_id = 's1'");
    f.card('s1', 'envelope', '<system-reminder>cobalt guidance</system-reminder>Ship the change');
    expect((await f.search('cobalt', { mode: 'fts', type: 'card' })).hits[0]?.preview).toBe('Ship the change');
  });

  it('previews a record without a line from the text around the word it matched', async () => {
    const f = fixture();
    f.plan('long', `${'opening words '.repeat(60)}the obsidian clause sits here ${'closing words '.repeat(60)}`);
    const [hit] = (await f.search('obsidian', { mode: 'fts' })).hits;
    expect(hit!.preview).toContain('obsidian clause');
    expect(hit!.preview.startsWith('…')).toBe(true);
  });

  it('refuses what it cannot search, naming what to send instead', async () => {
    const f = fixture();
    expect(await f.outcome('the of and', { mode: 'fts' })).toMatchObject({ code: 'stopwords_only' });
    f.spore('long-question', 'cobalt');
    const question = `${'Cobalt cobalt '.repeat(SEARCH_MAX_TERMS)}missing`;
    expect(await f.search(question, { mode: 'fts' })).toMatchObject({ hits: [] });
    expect(ids(await f.search(question, { mode: 'auto' }))).toEqual(['long-question']);
    expect((await f.search('COBALT cobalt', { mode: 'fts' })).wordTruncation).toBeUndefined();
    expect((await f.search('cobalt missing', { mode: 'fts' })).hits).toEqual([]);
    const tooLong = await f.outcome('a'.repeat(SEARCH_QUERY_MAX_CHARS + 1), { mode: 'semantic' });
    expect(tooLong).toMatchObject({ message: expect.stringContaining(`query has ${SEARCH_QUERY_MAX_CHARS + 1} characters; limit ${SEARCH_QUERY_MAX_CHARS}. Next call: myco_search`) });
    expect(await f.outcome('cobalt', { type: 'prompt' })).toMatchObject({ message: expect.stringContaining('send type card') });
    expect(await f.outcome('cobalt', { mode: 'fts', cursor: 'not-a-cursor' })).toMatchObject({ code: 'cursor_foreign' });
    for (const id of ['b1', 'b2', 'b3']) f.spore(id, 'bounded');
    const page = { mode: 'fts', limit: 1 } as const, first = (await f.search('bounded', page)).nextCursor!, second = (await f.search('bounded', { ...page, cursor: first })).nextCursor!;
    for (const [held, over] of [[second, { n: -1 }], [second, { n: 99 }], [first, { q: [] }], [first, { f: { spore: -1 } }], [first, { b: `${JSON.parse(atob(first)).b}.x` }]] as const) {
      expect(await f.outcome('bounded', { ...page, cursor: btoa(JSON.stringify({ ...JSON.parse(atob(held)), ...over })).replace(/=+$/, '') }), JSON.stringify(over)).toMatchObject({ code: 'cursor_foreign' });
    }
    expect(await f.outcome('cobalt', { order: 'time', type: 'session' })).toMatchObject({ message: expect.stringContaining('use type spore, plan or card') });
  });

  it('names the next call when match-all finds nothing for several searched words', async () => {
    const f = fixture();
    f.spore('sp', 'cobalt alone');
    const empty = await f.search('the cobalt quartz', { mode: 'fts' });
    const one = await f.search('quartz', { mode: 'fts' });
    const found = await f.search('cobalt alone', { mode: 'fts' });
    const any = await f.search('quartz zircon', { mode: 'fts', match: 'any' });
    const fallback = await f.search('the cobalt quartz', { mode: 'semantic', match: 'all' });
    expect([empty.hits, empty.note]).toEqual([[], 'No record holds all 2 searched words. Next call: myco_search with the same query and match: "any", or one subject per search.']);
    expect([one.hits, one.note, found.hits.map((hit) => hit.id), found.note, any.hits, any.note]).toEqual([[], undefined, ['sp'], undefined, [], undefined]);
    expect([fallback.mode, fallback.hits, fallback.fallback_reason, fallback.note]).toEqual(['fts', [], 'match_all', empty.note]);
  });
});

describe('a search by time', () => {
  it('lists one kind oldest first and continues to every match once across tied timestamps', async () => {
    const f = fixture();
    f.session('s1');
    f.sqlite.transaction(() => { for (let i = 0; i < 23; i += 1) f.card('s1', `t${String(i).padStart(2, '0')}`, 'garnet turn', { created_at: 1_000 + Math.floor(i / 5) * 1000 }); })();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 40; page += 1) {
      const answer = await f.search('garnet', { mode: 'fts', type: 'card', order: 'time', session_id: 's1', limit: 4, ...(cursor === undefined ? {} : { cursor }) });
      seen.push(...ids(answer));
      if (answer.nextCursor === null) break;
      cursor = answer.nextCursor;
    }
    expect(seen).toHaveLength(23);
    expect(new Set(seen).size).toBe(23);
    const times = seen.map((id) => Math.floor(Number(id.slice(1)) / 5));
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });
});

describe('the turn a card hit names', () => {
  it('gives each hit its own time and the turn it opens, only where the Project\'s session holds the prompt', async () => {
    const f = fixture();
    f.session('s');
    f.session('other');
    for (const session of ['s', 'other']) f.insert('session_documents', { project_id: 'search-a', session_id: session, state: 'live', generation: 1, updated_at: 1 });
    f.insert('session_prompts', { project_id: 'search-a', session_id: 's', generation: 1, prompt_id: 'turn', turn_key: 'turn', ord: 0, created_at: 1000, preview: 'opening request', text_chars: 15 });
    f.card('s', 'turn', 'cobalt answer', { created_at: 2000 });
    f.card('other', 'turn', 'cobalt answer', { created_at: 2100 });
    f.card('s', 'never-captured', 'cobalt answer', { created_at: 2200 });
    const hits = (await f.search('cobalt', { mode: 'fts', type: 'card', limit: 100 })).hits;
    expect(hits.map((r) => [r.session_id, r.id, r.created_at, r.turn]).sort()).toEqual([
      ['other', 'turn', 2100, null],
      ['s', 'never-captured', 2200, null],
      ['s', 'turn', 2000, { prompt_id: 'turn', preview: 'opening request', text_chars: 15, stored: false }],
    ]);
    f.spore('sp', 'cobalt advice', { created_at: 3000 });
    const spore = (await f.search('cobalt', { mode: 'fts', type: 'spore' })).hits[0]!;
    expect(spore.created_at).toBe(3000);
    expect('turn' in spore).toBe(false);
  });
});
