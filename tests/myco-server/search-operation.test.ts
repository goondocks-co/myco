import { afterEach, describe, expect, it } from 'bun:test';
import { searchFixture, type SearchFixture } from './helpers/search-fixture.js';

const opened: SearchFixture[] = [];
afterEach(() => { for (const f of opened.splice(0)) f.sqlite.close(); });
const fixture = () => { const f = searchFixture(); opened.push(f); return f; };
const ids = (answer: { hits: { id: string }[] }) => answer.hits.map((hit) => hit.id);

describe('a word search', () => {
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
});
