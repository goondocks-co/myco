/**
 * Knowledge's spores: the stream across every project and within one, its
 * filter bar and facets, paging, the old addresses, and a spore's article with
 * where it came from and how it changed.
 *
 * The clock is held at a fixed afternoon so every instant below sits on the day
 * it names, whatever the machine's own time.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { forgetProject } from '../../packages/myco-server/ui/src/lib/project-memory';
import { sporeAuthor, sporeHeadline, sporeTags, typeFacetRows, windowSince } from '../../packages/myco-server/ui/src/features/knowledge/words';
import { rawIdsIn } from '../helpers/raw-ids';
import { dateTimeWords } from '@goondocks/myco-shared/time-words';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Tuesday, September 29 2026, 16:00 local. */
const NOW = new Date(2026, 8, 29, 16, 0, 0).getTime();


const ADMIN = { sub: '1', login: 'ada', member: { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin' as const } };
const PROJECTS = { projects: [
  { projectId: 'proj_6d79636f3a3e1c0b', name: 'Myco', createdAt: 0, sessionCount: 3, lastActivityAt: NOW },
  { projectId: 'proj_a71a5c0e2b9d4f8e', name: 'Atlas web', createdAt: 0, sessionCount: 1, lastActivityAt: NOW - HOUR },
] };
const MYCO = 'proj_6d79636f3a3e1c0b';
const ATLAS = 'proj_a71a5c0e2b9d4f8e';
const MEMBERS = { members: [
  { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 1 },
  { id: 'mem_harness', label: 'harness', role: 'admin', linked: false, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 0 },
] };

const spore = (over: Record<string, unknown> = {}) => ({
  projectId: MYCO, id: 'gotcha-1a2b3c4d', agentId: 'agent_1', sessionId: 's1', observationType: 'gotcha', status: 'active',
  content: 'The cache lies after a rebase.\n\nClear it on checkout.', context: null, importance: 8, filePath: 'src/cache.ts', tags: null,
  contentHash: null, properties: null, author: 'run_4f1c9a2e7b', authorKind: 'run', provenanceKind: null, provenanceRef: null,
  agentLine: 'The cache lies after a rebase; clear it on checkout.', createdAt: NOW - HOUR, updatedAt: null, embedded: 0, ...over,
});
const FACETS = { type: { gotcha: 3, decision: 2, bug_fix: 1 }, project: { [MYCO]: 4, [ATLAS]: 2 } };
const stream = (spores: unknown[], total = spores.length, facets: unknown = FACETS, cursor: string | null = null) => Response.json({ spores, cursor, hasMore: cursor !== null, total, maxPage: 200, ...(facets === null ? {} : { facets }) });
const noMatches = () => Response.json({ hits: [], mode: 'fts', provider_unavailable: false, coverage: { state: 'ready', pendingBlobs: 0, horizon: null }, partial: false, asOf: 0, nextCursor: null });

const ROWS = [
  spore(),
  // Written today by curation from two spores observed months ago: listed under today, labelled with its observation.
  spore({ id: 'decision-2b3c4d5e', projectId: ATLAS, observationType: 'decision', agentLine: 'Validation messages name the field and the fix.', createdAt: NOW - 2 * HOUR, observedAt: NOW - 90 * DAY, sources: 2 }),
  // Saved without its one line: headlined by its type and day, with the start of what it says beneath.
  spore({ id: 'bug_fix-3c4d5e6f', observationType: 'bug_fix', agentLine: null, content: '# Port race\n\nBind port 0.', createdAt: NOW - DAY - HOUR }),
];

const originalFetch = globalThis.fetch;
(window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
beforeEach(() => { setSystemTime(new Date(NOW)); });
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; setSystemTime(); forgetProject(); });

type Routes = Record<string, () => Response | Promise<Response>>;

/** Answers a path with its query first, then the path alone; anything else is 404. Records every request. */
function server(routes: Routes): { requested: string[] } {
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    requested.push(url.pathname + url.search);
    return routes[url.pathname + url.search]?.() ?? routes[url.pathname]?.() ?? (url.pathname.endsWith('/curation')?Response.json({curation:null}):new Response(null, { status: 404 }));
  }) as typeof fetch;
  return { requested };
}

const base = (extra: Routes = {}): Routes => ({
  '/auth/me': () => Response.json(dashboardMe(ADMIN)),
  '/api/projects': () => Response.json(PROJECTS),
  '/api/members': () => Response.json(MEMBERS),
  ...extra,
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}{location.search}</div>;
}

function mount(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /><LocationProbe /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  return client;
}

const location = () => screen.getByTestId('location').textContent;
const asked = (requested: string[], url: string) => waitFor(() => expect(requested).toContain(url));

/** Opens a design-system select by its label and picks one option, the way a person does. */
async function pick(label: string, option: string) {
  fireEvent.click(await screen.findByRole('combobox', { name: new RegExp(`^${label}(?::|$)`) }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
}

function screenWidth(width: number): void {
  window.matchMedia = ((query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    const min = /min-width:\s*(\d+)px/.exec(query);
    const matches = (max === null || width <= Number(max[1])) && (min === null || width >= Number(min[1]));
    return { matches, media: query, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false };
  }) as typeof window.matchMedia;
}
const originalMatchMedia = window.matchMedia;
afterEach(() => { window.matchMedia = originalMatchMedia; });

/** Visible text carrying a raw id, outside the facts panel and the test's own location probe. */
const rawIdsInPage = (): string[] => rawIdsIn(document.body, ['[data-testid="location"]']);

const cards = () => [...document.querySelectorAll<HTMLElement>('[data-spore-stream] li[data-spore]')];

describe('the spore stream', () => {
  it('lists current spores across every project, headlined by their one line, under the day each was saved', async () => {
    const { requested } = server(base({ '/api/spores?status=active&limit=25': () => stream(ROWS, 6) }));
    mount('/knowledge');
    expect(await screen.findByRole('heading', { level: 1, name: 'Knowledge' })).toBeTruthy();
    await waitFor(() => expect(cards()).toHaveLength(3));
    expect(requested).toContain('/api/spores?status=active&limit=25');
    const [first, second, third] = cards();
    expect(within(first!).getByRole('link').textContent).toBe('The cache lies after a rebase; clear it on checkout.');
    expect(first!.textContent).toContain('Gotcha');
    expect(first!.textContent).toContain('Myco');
    expect(second!.textContent).toContain('Atlas web');
    expect(second!.textContent).toContain('Decision');
    expect([second!.closest('section')?.querySelector('h2')?.textContent, second!.querySelector('[data-spore-origin]')?.textContent, second!.textContent?.includes('Saved at'), second!.querySelector('[data-spore-observed]') !== null])
      .toEqual(['Today', 'Merged from 2 spores', true, true]);
    // No one line: the type and the day head it, and the start of what it says follows.
    expect(within(third!).getByRole('link').textContent).toBe('Fix saved Sep 28');
    expect(third!.textContent).toContain('Port race');
    expect(third!.hasAttribute('data-unlined')).toBe(true);
    const days = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent).filter((t) => t === 'Today' || t === 'Yesterday');
    expect(days).toEqual(['Today', 'Yesterday']);
    expect(within(first!).getByRole('link').getAttribute('href')).toBe(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    expect(screen.getByText('6 current spores')).toBeTruthy();
    expect(within(screen.getByRole('navigation', { name: 'Knowledge sections' })).getAllByRole('link').map((a) => a.textContent)).toEqual(['Spores', 'Plans']);
    expect(within(screen.getByRole('navigation', { name: 'Pages' })).getByRole('link', { name: 'Knowledge' }).getAttribute('aria-current')).toBe('page');
    expect(rawIdsInPage()).toEqual([]);
  });

  it('marks a spore no longer current, filters by status and period on the server, and searches what the spores say, all in the URL', async () => {
    const since = windowSince('week', NOW);
    const { requested } = server(base({
      '/api/spores?status=active&limit=25': () => stream(ROWS),
      '/api/spores?status=superseded&limit=25': () => stream([spore({ id: 'gotcha-9a8b7c6d', status: 'superseded', agentLine: 'The old port rule.' })]),
      [`/api/spores?status=superseded&since=${since}&limit=25`]: () => stream([spore({ id: 'gotcha-9a8b7c6d', status: 'superseded', agentLine: 'The old port rule.' })]),
      [`/api/search?q=port&type=spore&limit=20&since=${Math.floor(since! / 1000)}&status=superseded`]: () => noMatches(),
    }));
    mount('/knowledge');
    await waitFor(() => expect(cards()).toHaveLength(3));
    await pick('Status', 'Replaced');
    await asked(requested, '/api/spores?status=superseded&limit=25');
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(cards()[0]!.textContent).toContain('Replaced');
    expect(cards()[0]!.getAttribute('data-spore')).toBe('superseded');
    await pick('Date', 'Dated in the past 7 days');
    await asked(requested, `/api/spores?status=superseded&since=${since}&limit=25`);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter spores' }), { target: { value: 'port' } });
    await asked(requested, `/api/search?q=port&type=spore&limit=20&since=${Math.floor(since! / 1000)}&status=superseded`);
    expect(await screen.findByText('No spores match “port”.')).toBeTruthy();
    expect(location()).toBe('/knowledge?status=superseded&window=week&q=port');
    fireEvent.click(screen.getByRole('button', { name: 'Clear search and filters' }));
    await waitFor(() => expect(location()).toBe('/knowledge'));
    await waitFor(() => expect(cards()).toHaveLength(3));
  });

  it('shows the type and project facets with the server’s counts; a type narrows in place, a project leads to its Knowledge with the filters kept', async () => {
    const { requested } = server(base({
      '/api/spores?status=active&limit=25': () => stream(ROWS),
      '/api/spores?type=decision&status=active&limit=25': () => stream([ROWS[1]], 2, { ...FACETS, project: { [ATLAS]: 2 } }),
      [`/api/spores?project=${ATLAS}&type=decision&status=active&limit=25`]: () => stream([ROWS[1]], 2),
    }));
    mount('/knowledge');
    await waitFor(() => expect(cards()).toHaveLength(3));
    const types = screen.getByRole('region', { name: 'Type' });
    const typeRows = within(types).getAllByRole('button');
    expect(typeRows.map((b) => b.textContent)).toEqual(['Everything6', 'Decisions2', 'Gotchas3', 'Fixes1']);
    expect(typeRows[0]!.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(types).getByRole('button', { name: /Decisions/ }));
    await asked(requested, '/api/spores?type=decision&status=active&limit=25');
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(location()).toBe('/knowledge?type=decision');
    // Everything still counts every type under the other filters, not the two spores the picked type holds.
    const picked = within(screen.getByRole('region', { name: 'Type' })).getAllByRole('button');
    expect(picked[0]!.textContent).toBe('Everything6');
    expect(picked[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(within(screen.getByRole('region', { name: 'Type' })).getByRole('button', { name: /Decisions/ }).getAttribute('aria-pressed')).toBe('true');
    const projects = screen.getByRole('region', { name: 'Project' });
    expect(within(projects).getAllByRole('link').map((a) => a.textContent)).toEqual(['All projects2', 'Atlas web2']);
    fireEvent.click(within(projects).getByRole('link', { name: /Atlas web/ }));
    await waitFor(() => expect(location()).toBe(`/p/${ATLAS}/knowledge?type=decision`));
    await asked(requested, `/api/spores?project=${ATLAS}&type=decision&status=active&limit=25`);
    // Within one project the cards leave the project out, and "All projects" leads back.
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(cards()[0]!.textContent).not.toContain('Atlas web');
    expect(within(screen.getByRole('region', { name: 'Project' })).getByRole('link', { name: /All projects/ }).getAttribute('href')).toBe('/knowledge?type=decision');
    expect(within(screen.getByRole('navigation', { name: 'Knowledge sections' })).getAllByRole('link').map((a) => a.textContent)).toEqual(['Spores', 'Plans', 'Code map']);
  });

  it('moves the type into the filter bar on a narrow screen', async () => {
    screenWidth(390);
    const { requested } = server(base({
      '/api/spores?status=active&limit=25': () => stream(ROWS),
      '/api/spores?type=gotcha&status=active&limit=25': () => stream([ROWS[0]], 1),
    }));
    mount('/knowledge');
    await waitFor(() => expect(cards()).toHaveLength(3));
    expect(screen.queryByRole('region', { name: 'Type' })).toBeNull();
    await pick('Type', 'Gotchas (3)');
    await asked(requested, '/api/spores?type=gotcha&status=active&limit=25');
  });

  it('reads the next page by the cursor the last page answered, listing a repeated spore once', async () => {
    const page = Array.from({ length: 25 }, (_, i) => spore({ id: `a${i}`, agentLine: `Spore number ${i}`, createdAt: NOW - (i + 1) * MINUTE }));
    const { requested } = server(base({
      '/api/spores?status=active&limit=25': () => stream(page, 27, FACETS, 'c1'),
      '/api/spores?status=active&limit=25&cursor=c1': () => stream([page[24], spore({ id: 'b1', agentLine: 'Spore after the page' })], 27, null),
    }));
    mount('/knowledge');
    await waitFor(() => expect(cards()).toHaveLength(25));
    expect(screen.getByText('Showing 25 of 27 spores')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await asked(requested, '/api/spores?status=active&limit=25&cursor=c1');
    await waitFor(() => expect(cards()).toHaveLength(26));
    expect(screen.getByText('Spore after the page')).toBeTruthy();
    // The facets came with the first page and still count the whole match.
    expect(within(screen.getByRole('region', { name: 'Type' })).getAllByRole('button')[0]!.textContent).toBe('Everything6');
  });

  it('lists a search’s best matches under the filters picked, and reads the next ones by cursor until none follow', async () => {
    const hit = (id: string, title: string) => ({ id, type: 'spore', title, observation_type: 'decision', preview: title, score: 1, created_at: NOW - MINUTE, projectId: MYCO });
    const answer = (results: unknown[], cursor: string | null) => Response.json({ hits: results, mode: 'fts', provider_unavailable: false, coverage: { state: 'ready', pendingBlobs: 0, horizon: null }, partial: false, asOf: 0, nextCursor: cursor });
    const { requested } = server(base({
      '/api/spores?type=decision&limit=25': () => stream(ROWS),
      '/api/search?q=port&type=spore&limit=20&observation_type=decision&status=all': () => answer([hit('gotcha-1', 'Ports collide in parallel tests')], 'c1'),
      '/api/search?q=port&type=spore&limit=20&observation_type=decision&status=all&cursor=c1': () => answer([hit('gotcha-2', 'The second port match')], null),
    }));
    mount('/knowledge?type=decision&q=port&status=all');
    expect(await screen.findByText('Ports collide in parallel tests')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('The second port match')).toBeTruthy();
    expect(requested).toContain('/api/search?q=port&type=spore&limit=20&observation_type=decision&status=all&cursor=c1');
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('never says no spores match while older ones follow a page the filters emptied: Show more reads them', async () => {
    const hit = (id: string, title: string) => ({ id, type: 'spore', title, preview: '', score: 1, created_at: NOW - MINUTE, projectId: MYCO });
    const answer = (results: unknown[], cursor: string | null) => Response.json({ hits: results, mode: 'fts', provider_unavailable: false, coverage: { state: 'ready', pendingBlobs: 0, horizon: null }, partial: true, asOf: 0, nextCursor: cursor });
    const FIRST = '/api/search?q=port&type=spore&limit=20&status=active';
    server(base({
      '/api/spores?status=active&limit=25': () => stream(ROWS),
      [FIRST]: () => answer([], 'c1'),
      [`${FIRST}&cursor=c1`]: () => answer([hit('gotcha-3', 'An older port match')], null),
    }));
    mount('/knowledge?q=port');
    expect(await screen.findByText('None of the newest spores fit these filters; older ones follow.')).toBeTruthy();
    expect(screen.queryByText('No spores match “port”.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('An older port match')).toBeTruthy();
  });

  it('reads a search again from its first page when the matches changed under it, discarding the pages read', async () => {
    const hit = (id: string, title: string) => ({ id, type: 'spore', title, preview: '', score: 1, created_at: NOW - MINUTE, projectId: MYCO });
    const answer = (results: unknown[], cursor: string | null) => Response.json({ hits: results, mode: 'fts', provider_unavailable: false, coverage: { state: 'ready', pendingBlobs: 0, horizon: null }, partial: false, asOf: 0, nextCursor: cursor });
    const FIRST = '/api/search?q=port&type=spore&limit=20&status=active';
    let firstReads = 0;
    const { requested } = server(base({
      '/api/spores?status=active&limit=25': () => stream(ROWS),
      [FIRST]: () => (++firstReads === 1 ? answer([hit('gotcha-1', 'The first reading')], 'c1') : answer([hit('gotcha-9', 'Read again after the change')], null)),
      [`${FIRST}&cursor=c1`]: () => Response.json({ error: 'stale_cursor', reason: 'the matches changed since the first page of this search' }, { status: 409 }),
    }));
    mount('/knowledge?q=port');
    expect(await screen.findByText('The first reading')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('The list changed while you were reading it.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Read it again from the top' }));
    expect(await screen.findByText('Read again after the change')).toBeTruthy();
    expect(screen.queryByText('The first reading')).toBeNull();
    expect(requested.filter((path) => path === FIRST)).toHaveLength(2);
    expect(requested.filter((path) => path.includes('cursor=c1'))).toHaveLength(1);
  });

  it('says there are none yet on a quiet deployment, and none match when filtered', async () => {
    server(base({ '/api/spores?status=active&limit=25': () => stream([], 0, { type: {}, project: {} }) }));
    mount('/knowledge');
    expect(await screen.findByText('No spores yet. Myco writes them as it learns from your sessions.')).toBeTruthy();
  });

  it('says when a project has too few spores for Myco to bring any into prompts, and stops saying it at the minimum', async () => {
    const page = (spores: number) => Response.json({ spores: [spore()], cursor: null, hasMore: false, total: 1, maxPage: 200, facets: FACETS, promptMemory: { spores, minimum: 5 } });
    server(base({ [`/api/spores?project=${MYCO}&status=active&limit=25`]: () => page(2) }));
    mount(`/p/${MYCO}/knowledge`);
    expect(await screen.findByText('Myco starts bringing spores into your agents’ prompts once this project has 5 spores. It has 2.')).toBeTruthy();
    cleanup();
    server(base({ [`/api/spores?project=${MYCO}&status=active&limit=25`]: () => page(5) }));
    mount(`/p/${MYCO}/knowledge`);
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(document.querySelector('[data-prompt-memory]')).toBeNull();
  });

  it('sends the old spores list, with its filters, to Knowledge under the same project', async () => {
    const { requested } = server(base({ [`/api/spores?project=${MYCO}&type=gotcha&status=superseded&limit=25`]: () => stream([spore({ status: 'superseded' })], 1) }));
    mount(`/p/${MYCO}/spores?status=superseded&type=gotcha&offset=25`);
    await waitFor(() => expect(location()).toBe(`/p/${MYCO}/knowledge?status=superseded&type=gotcha`));
    await asked(requested, `/api/spores?project=${MYCO}&type=gotcha&status=superseded&limit=25`);
  });

  it('says not found for a project that does not exist', async () => {
    server(base());
    mount('/p/nope/knowledge');
    expect(await screen.findByText('Not found')).toBeTruthy();
  });
});

describe('a spore’s article', () => {
  const article = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => Response.json({
    spore: { ...spore({ status: 'superseded', context: 'Seen on **both** targets.', tags: '["cache","git"]', ...over }), sourceCreatedAt: NOW - 90 * MINUTE },
    supersededBy: ['gotcha-7a8b9c0d'], supersedes: ['gotcha-0a1b2c3d'], resolution: null, authorTask: 'Learn from sessions', ...extra,
  });
  const sessionBody = {
    session: { projectId: MYCO, sessionId: 's1', agent: 'codex', title: 'Flaky test port collision fixed', label: 's1', summary: null, startedAt: NOW - 2 * HOUR, firstReceivedAt: NOW - 2 * HOUR, lastReceivedAt: NOW - HOUR, endedAt: NOW - HOUR, memberId: null, memberLabel: null, runtimeLabel: null, branch: null, originPath: null, startedBy: null, continues: null, parentReason: null, endedBy: null, endedByLabel: null },
    untitled: null, counts: { prompts: 2, toolCalls: 0, responses: 2, plans: 0, attachments: 0 }, release: null, outcome: { runs: [], spores: { total: 0, items: [] } }, projectId: MYCO,
  };
  const sessionAnswer = Response.json(sessionBody);
  const neighbour = (id: string, line: string) => () => Response.json({ spore: { ...spore({ id, agentLine: line }), sourceCreatedAt: null }, supersededBy: [], supersedes: [], resolution: null, authorTask: null });

  it('shows both replacements when a consolidated note was split', async () => {
    server(base({
      [`/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`]: () => article({status:'consolidated',sessionId:null}, {supersededBy:['gotcha-7a8b9c0d','decision-2b3c4d5e'], supersedes:[]}),
      [`/api/projects/${MYCO}/spores/gotcha-7a8b9c0d`]: neighbour('gotcha-7a8b9c0d','When checking out a branch, clear the cache.'),
      [`/api/projects/${MYCO}/spores/decision-2b3c4d5e`]: neighbour('decision-2b3c4d5e','When delivery stalls, retain queued capture.'),
      [`/api/projects/${MYCO}/sessions/s1`]: () => sessionAnswer,
    }));
    mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    expect(await screen.findByRole('link',{name:'When checking out a branch, clear the cache.'})).toBeTruthy();
    expect(await screen.findByRole('link',{name:'When delivery stalls, retain queued capture.'})).toBeTruthy();
  });

  it('reads as an article: the replacement first, the one line, the body, context, tags, how it changed, where it came from and the facts', async () => {
    server(base({
      [`/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`]: () => article(),
      [`/api/projects/${MYCO}/spores/gotcha-7a8b9c0d`]: neighbour('gotcha-7a8b9c0d', 'Clear the cache on every checkout, not only after a rebase.'),
      [`/api/projects/${MYCO}/spores/gotcha-0a1b2c3d`]: () => new Response(null, { status: 404 }),
      [`/api/projects/${MYCO}/sessions/s1`]: () => sessionAnswer,
    }));
    mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    const title = await screen.findByRole('heading', { level: 1 });
    expect(title.textContent).toBe('The cache lies after a rebase; clear it on checkout.');
    // The page names its project in the scope switcher beside its breadcrumbs.
    const scope = screen.getByRole('button', { name: 'Showing: Myco' });
    fireEvent.keyDown(scope, { key: 'Enter' });
    const scopes = await screen.findByRole('menu', { name: /^Showing: / });
    // "All projects" leads to the list across every project, and says it leaves this page.
    expect(scopes.querySelector('[data-scope-option="all"]')!.textContent).toBe('All projectsLeaves this page for the list across every project.');
    expect(scopes.querySelector('[data-scope-all-reason]')).toBeNull();
    fireEvent.keyDown(scopes, { key: 'Escape' });
    const page = document.querySelector('[data-spore-article]')!;
    // The replacement leads, named by its line.
    const replaced = page.querySelector('[data-spore-replaced]') as HTMLElement;
    expect(replaced.textContent).toContain('This spore was replaced.');
    const next = await within(replaced).findByRole('link', { name: 'Clear the cache on every checkout, not only after a rebase.' });
    expect(next.getAttribute('href')).toBe(`/p/${MYCO}/spores/gotcha-7a8b9c0d`);
    expect(within(page as HTMLElement).getByText('Replaced', { selector: '[data-spore-status]' })).toBeTruthy();
    expect(page.querySelector('[data-spore-body]')!.textContent).toContain('Clear it on checkout.');
    expect(page.querySelector('[data-spore-context]')!.textContent).toContain('Seen on both targets.');
    expect(within(screen.getByRole('list', { name: 'Tags' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['cache', 'git']);
    // At its foot, what it replaced: here a spore the project no longer holds.
    const lineage = page.querySelector('[data-spore-lineage]') as HTMLElement;
    expect(within(lineage).getByRole('heading', { name: 'What it replaced' })).toBeTruthy();
    expect(await within(lineage).findByText('A spore this project no longer holds')).toBeTruthy();
    expect(within(lineage).queryByRole('link', { name: /Clear the cache on every checkout/ })).toBeNull();
    // Where it came from: the session by its title and the run that wrote it.
    const origin = page.querySelector('[data-spore-origin]') as HTMLElement;
    expect(await within(origin).findByText('Flaky test port collision fixed')).toBeTruthy();
    expect(within(origin).getByRole('link', { name: 'Open the session →' }).getAttribute('href')).toBe(`/p/${MYCO}/sessions/s1`);
    expect(within(origin).queryByRole('link', { name: 'The turn it came from →' })).toBeNull();
    expect(within(origin).getByRole('link', { name: 'The run that wrote it →' }).getAttribute('href')).toBe(`/p/${MYCO}/work/runs/run_4f1c9a2e7b`);
    expect(origin.querySelector('[data-spore-author="run"]')!.textContent).toContain('Myco wrote it in a run of Learn from sessions.');
    const facts = page.querySelector('[data-facts]') as HTMLElement;
    expect(facts.textContent).toContain('Importance8 of 10');
    expect(facts.textContent).toContain('src/cache.ts');
    expect(within(facts).getByRole('button', { name: 'Copy spore id' })).toBeTruthy();
    const crumbs = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(crumbs).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Knowledge', `/p/${MYCO}/knowledge`], ['Spores', `/p/${MYCO}/knowledge`], ['Myco', `/p/${MYCO}`],
    ]);
    expect(within(screen.getByRole('navigation', { name: 'Pages' })).getByRole('link', { name: 'Knowledge' }).getAttribute('aria-current')).toBe('page');
    expect(rawIdsInPage()).toEqual([]);
  });

  it('names a member who saved it by name, and a spore without its line by its type and day', async () => {
    server(base({
      [`/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`]: () => article({ status: 'active', author: 'mem_q3Vb8xRk2LmT7wYz', authorKind: 'member', agentLine: null, observationType: 'decision', context: null, tags: null }, { supersededBy: [], supersedes: [] }),
      [`/api/projects/${MYCO}/sessions/s1`]: () => sessionAnswer,
    }));
    mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Decision saved Sep 29');
    expect(await screen.findByText('Saved by Ada.')).toBeTruthy();
    expect(document.querySelector('[data-facts]')!.textContent).toContain('Saved');
    expect(document.querySelector('[data-spore-replaced]')).toBeNull();
    expect(document.querySelector('[data-spore-lineage]')).toBeNull();
    expect(rawIdsInPage()).toEqual([]);
  });

  it('labels a curated source date Observed and its application time Changed', async () => {
    server(base({
      [`/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`]: () => article({ createdAt: NOW - HOUR, observedAt: NOW - DAY, updatedAt: NOW, agentLine: null }, { supersededBy: [], supersedes: [] }),
    }));
    mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Gotcha observed Sep 28');
    const facts=document.querySelector('[data-facts]') as HTMLElement;
    expect(facts.textContent).toContain('Observed');
    expect(facts.textContent).toContain('Changed');
    expect(facts.textContent).not.toContain('Saved');
  });

  it('says a spore Myco 1.4 wrote was imported, by the kind the server names, never by the author id’s shape', async () => {
    server(base({
      // Imported spores carry the importing member as their author; only the kind tells them apart.
      [`/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`]: () => article({ author: 'mem_q3Vb8xRk2LmT7wYz', authorKind: 'imported' }, { supersededBy: [], supersedes: [] }),
      [`/api/projects/${MYCO}/sessions/s1`]: () => sessionAnswer,
    }));
    mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    await waitFor(() => expect(document.querySelector('[data-spore-author]')).not.toBeNull());
    const origin = document.querySelector('[data-spore-author]') as HTMLElement;
    expect(origin.getAttribute('data-spore-author')).toBe('imported');
    expect(origin.textContent).toBe('Imported from Myco 1.4.');
    expect(screen.queryByText(/Saved by/)).toBeNull();
    expect(rawIdsInPage()).toEqual([]);
  });

  it('lets an admin retire a current spore only with a reason, then restore it, and names who did each to every member by the name the members list gives', async () => {
    const path = `/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`;
    const mine = { author: ADMIN.member.id, authorKind: 'member' };
    const by = { ...mine, newSporeId: null, createdAt: NOW - MINUTE };
    const states = {
      active: () => article({ ...mine, status: 'active', revision: 0 }, { supersededBy: [], supersedes: [], resolution: null }),
      retired: () => article({ ...mine, status: 'obsolete', revision: 1 }, { supersededBy: [], supersedes: [], resolution: { ...by, action: 'obsolete', reason: 'The cache was removed' } }),
      restored: () => article({ ...mine, status: 'active', revision: 2 }, { supersededBy: [], supersedes: [], resolution: { ...by, action: 'restore', reason: null } }),
    };
    let state: keyof typeof states = 'active';
    const sent: Array<[string, unknown]> = [];
    // The server names a member who joined with only their id by the GitHub login they sign in with.
    const named = { members: MEMBERS.members.map((m) => m.id === ADMIN.member.id ? { ...m, label: 'ada' } : m) };
    const routes = base({ [`/api/projects/${MYCO}/sessions/s1`]: () => sessionAnswer, '/api/members': () => Response.json(named) });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'https://s');
      if (init?.method === 'POST') {
        sent.push([url.pathname, JSON.parse(String(init.body))]);
        state = url.pathname.endsWith('/retire') ? 'retired' : 'restored';
      }
      if (url.pathname === path || url.pathname.startsWith(`${path}/`)) return states[state]();
      return routes[url.pathname]?.() ?? new Response(null, { status: 404 });
    }) as typeof fetch;
    mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);

    fireEvent.click(await screen.findByRole('button', { name: 'Retire' }));
    const retiring = await screen.findByRole('dialog');
    const confirm = within(retiring).getByRole('button', { name: 'Retire spore' });
    const reason = within(retiring).getByLabelText('Why it no longer holds');
    for (const text of ['', '   ']) {
      fireEvent.change(reason, { target: { value: text } });
      fireEvent.click(confirm);
      expect((confirm as HTMLButtonElement).disabled).toBe(true);
    }
    expect(sent).toEqual([]);
    fireEvent.change(reason, { target: { value: 'The cache was removed' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(document.querySelector('[data-spore-status]')?.textContent).toBe('Retired'));
    expect(sent).toEqual([[`${path}/retire`, { reason: 'The cache was removed', revision: 0 }]]);
    const note = document.querySelector('[data-spore-retired]')!;
    expect(note.textContent).toContain(`Retired by ada, ${dateTimeWords(NOW - MINUTE, NOW)}.`);
    expect(document.querySelector('[data-spore-author]')?.textContent).toBe('Saved by ada.');
    expect(note.textContent).toContain('Why: The cache was removed');

    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Restore spore' }));
    await waitFor(() => expect(document.querySelector('[data-spore-status]')).toBeNull());
    expect(sent[1]).toEqual([`${path}/restore`, { revision: 1 }]);
    const facts = document.querySelector('[data-facts]') as HTMLElement;
    expect(facts.textContent).toContain('StatusCurrent');
    expect([...facts.querySelectorAll('dt')].find((dt) => dt.textContent === 'Restored')?.nextElementSibling?.textContent).toBe(`by ada, ${dateTimeWords(NOW - MINUTE, NOW)}`);
    expect(document.querySelector('[data-spore-retired]')).toBeNull();
    expect(rawIdsInPage()).toEqual([]);

    cleanup();
    state = 'retired';
    routes['/auth/me'] = () => Response.json(dashboardMe({ sub: '2', login: 'lin', member: { id: 'mem_Hn5pC0dJfA9sEu', label: 'Lin', role: 'member' as const } }));
    mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    await screen.findByRole('heading', { level: 1 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(document.querySelector('[data-spore-retired]')?.textContent).toContain(`Retired by ada, ${dateTimeWords(NOW - MINUTE, NOW)}.`);
    expect(document.querySelector('[data-spore-author]')?.textContent).toBe('Saved by ada.');
    expect(document.querySelector('[data-spore-change]')).toBeNull();
  });

  it('keeps the dialog open with the reload advice when the spore changed since the page read it, and changes nothing on the page', async () => {
    const path = `/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`;
    let posts = 0;
    const routes = base({ [`/api/projects/${MYCO}/sessions/s1`]: () => sessionAnswer });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'https://s');
      if (init?.method === 'POST') {
        posts += 1;
        return Response.json({ error: 'spore_changed', message: 'changed', status: 'obsolete', revision: 1 }, { status: 409 });
      }
      if (url.pathname === path) return article({ status: 'active', revision: 0 }, { supersededBy: [], supersedes: [] });
      return routes[url.pathname]?.() ?? new Response(null, { status: 404 });
    }) as typeof fetch;
    mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    const before = (await screen.findByRole('heading', { level: 1 })).textContent;

    fireEvent.click(await screen.findByRole('button', { name: 'Retire' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Why it no longer holds'), { target: { value: 'Out of date' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retire spore' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Reload the page and try again');
    expect(posts).toBe(1);
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect((within(dialog).getByLabelText('Why it no longer holds') as HTMLTextAreaElement).value).toBe('Out of date');
    expect(document.querySelector('[data-spore-status]')).toBeNull();
    expect(document.querySelector('[data-spore-retired]')).toBeNull();
    expect(document.querySelector('[data-spore-title]')!.textContent).toBe(before);
  });

  it('erases only the revision an admin was asked about, then shows none of its words even when every later read fails, and names linked records without theirs', async () => {
    const path = `/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`;
    const sent: unknown[] = [];
    let revision = 3;
    const other = { id: 'gotcha-7a8b9c0d', line: 'Never commit heliotrope again.' };
    const routes = base({
      [`/api/projects/${MYCO}/sessions/s1`]: () => Response.json(sessionBody),
      [`/api/projects/${MYCO}/spores/${other.id}`]: neighbour(other.id, other.line),
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'https://s');
      if (init?.method === 'POST') {
        sent.push([url.pathname, JSON.parse(String(init.body))]);
        return Response.json({ spore: 'gotcha-1a2b3c4d', status: 'superseded', revision: revision + 1, erased_at: NOW - MINUTE, erased_by: 'mem_q3Vb8xRk2LmT7wYz', already: false, not_erased: [] });
      }
      if (url.pathname === path) return sent.length > 0 ? new Response(null, { status: 500 })
        : article({ revision, content: 'heliotrope is the password', agentLine: 'Use heliotrope.', filePath: 'heliotrope.md', properties: '{"w":"heliotrope"}', contentHash: 'heliotrope' }, { supersededBy: [other.id], supersedes: [] });
      return routes[url.pathname]?.() ?? new Response(null, { status: 404 });
    }) as typeof fetch;
    const client = mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    await screen.findByRole('link', { name: other.line });
    await screen.findByText('Flaky test port collision fixed');
    fireEvent.click(await screen.findByRole('button', { name: 'Erase' }));
    const dialog = await screen.findByRole('dialog', { name: 'Erase this spore?' });
    for (const warning of ['This can’t be undone.', 'A current spore is retired by this.', 'The explanation of a curation decision it took part in', 'The session it was learned from', 'Records of Myco’s runs', 'Backups and recovery copies']) expect(dialog.textContent).toContain(warning);

    revision = 4;
    await act(() => client.invalidateQueries({ queryKey: ['spore'] }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('This spore changed while this was open');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Erase for good' }));
    expect(sent).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Erase' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Erase for good' }));

    await waitFor(() => expect(document.querySelector('[data-spore-erased]')?.textContent).toContain(`Erased by Ada, ${dateTimeWords(NOW - MINUTE, NOW)}.`));
    expect(sent).toEqual([[`${path}/erase`, { revision: 4 }]]);
    expect(document.querySelector('[data-spore-status]')?.textContent).toBe('Replaced, erased');
    const cached = client.getQueryData(['spore', MYCO, 'gotcha-1a2b3c4d']);
    expect(cached).toMatchObject({ spore: { properties: null, contentHash: null } });
    expect(JSON.stringify(cached)).not.toContain('heliotrope');
    const page = document.querySelector('[data-spore-article]') as HTMLElement;
    for (const words of ['heliotrope', 'Flaky test port collision fixed']) expect(page.textContent).not.toContain(words);
    expect(within(page).getByRole('list', { name: 'What replaced it' }).querySelector('a')?.getAttribute('href')).toBe(`/p/${MYCO}/spores/${other.id}`);
    expect(within(page).getByRole('link', { name: 'Open the session →' })).toBeTruthy();
    for (const name of ['Erase', 'Restore', 'Retire']) expect(within(page).queryByRole('button', { name })).toBeNull();
  });

  it('says not found for a spore the project does not hold', async () => {
    server(base());
    mount(`/p/${MYCO}/spores/missing`);
    expect(await screen.findByText('Not found')).toBeTruthy();
  });
it('an admin sees the whole undo plan on a source page and confirms once, then sees the restored reason',async()=>{
  const path=`/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`;
  const view={unit:{id:'run_undo',kind:'answer',undoneAt:null as number|null,undoneBy:null,undoneLabel:null as string|null},restore:[{id:'gotcha-1a2b3c4d',label:'The original situation.'}],retire:[{id:'gotcha-output',label:'The combined situation.'}],blocker:null};
  let undid=false;
  const {requested}=server(base({
    [path]:()=>article({status:undid?'active':'consolidated',sessionId:null},{supersededBy:undid?[]:['gotcha-output'],supersedes:[],resolution:undid?{action:'restore',author:ADMIN.member.id,authorKind:'member',reason:'Curation undone by Ada. Original notes restored.',createdAt:NOW,newSporeId:null}:null}),
    [path+'/curation']:()=>Response.json({curation:{...view,unit:{...view.unit,undoneAt:undid?NOW:null,undoneLabel:undid?'Ada':null}}}),
    [`/api/projects/${MYCO}/spores/gotcha-output`]:neighbour('gotcha-output','The combined situation.'),
    [`/api/projects/${MYCO}/curation/run_undo/undo`]:()=>{undid=true;return Response.json({ok:true,curation:{...view,unit:{...view.unit,undoneAt:NOW,undoneLabel:'Ada'}}});},
  }));
  mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
  fireEvent.click(await screen.findByRole('button',{name:'Undo curation'}));
  const dialog=await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('It all happens at once, or not at all.');
  expect(within(dialog).getByRole('link',{name:'The original situation.'}).getAttribute('href')).toBe(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
  expect(within(dialog).getByRole('link',{name:'The combined situation.'})).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button',{name:'Undo curation'}));
  expect(await screen.findByText('This curation was undone by Ada.')).toBeTruthy();
  expect(await screen.findByText('Curation undone by Ada. Original notes restored.')).toBeTruthy();
  expect(requested.filter(path=>path.endsWith('/undo'))).toHaveLength(1);
  expect(rawIdsInPage()).toEqual([]);
});

it.each([{kind:'merge',status:'obsolete',word:'Retired'},{kind:'resolution',status:'active',word:'Current'}])('leaves a $word target out of retirement for a $kind undo',async({kind,status,word})=>{
  const path=`/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`;
  const label='The existing replacement guidance.';
  server(base({
    [path]:()=>article({status,sessionId:null},{supersededBy:[],supersedes:[]}),
    [path+'/curation']:()=>Response.json({curation:{unit:{id:'one-operation',kind,undoneAt:null,undoneBy:null,undoneLabel:null},
      restore:[{id:'original-note',label:'The original guidance.'}],retire:[],leave:[{id:'gotcha-1a2b3c4d',label,status}],blocker:null}}),
  }));
  mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);fireEvent.click(await screen.findByRole('button',{name:'Undo curation'}));
  const dialog=await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('Spores listed as left stay as they are.');
  expect(within(dialog).queryByRole('heading',{name:'Spores it wrote, to retire'})).toBeNull();
  expect(within(dialog).getByRole('heading',{name:'Spores left as they are'})).toBeTruthy();
  expect(within(dialog).getByRole('link',{name:label})).toBeTruthy();expect(dialog.textContent).toContain('— '+word);
});

it('a member sees lineage but no undo control or history request',async()=>{
  const path=`/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`;
  const {requested}=server(base({
    '/auth/me':()=>Response.json(dashboardMe({...ADMIN,member:{...ADMIN.member,role:'member'}})),
    [path]:()=>article({sessionId:null},{supersededBy:[],supersedes:[]}),
  }));
  mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
  await screen.findByRole('heading',{level:1});
  expect(screen.queryByRole('button',{name:'Undo curation'})).toBeNull();
  expect(requested).not.toContain(path+'/curation');
});

});

describe('the knowledge words', () => {
  it('reads each author, headline, tag list, facet and period', () => {
    expect([
      sporeAuthor({ author: 'run_abc123', authorKind: 'run' }), sporeAuthor({ author: 'mem_q3Vb8xRk2L', authorKind: 'member' }), sporeAuthor({ author: 'mem_q3Vb8xRk2L', authorKind: 'imported' }),
      sporeAuthor({ author: 'eg_1', authorKind: 'grant' }), sporeAuthor({ author: null, authorKind: null }), sporeAuthor({ author: 'run_abc123' }),
      // The kind decides, not the id's prefix: a run pruned by retention still reads as a run.
      sporeAuthor({ author: 'a1b2c3', authorKind: 'run' }),
    ]).toEqual([
      { kind: 'run', runId: 'run_abc123' }, { kind: 'member', memberId: 'mem_q3Vb8xRk2L' }, { kind: 'imported' },
      { kind: 'key' }, { kind: 'unknown' }, { kind: 'unknown' },
      { kind: 'run', runId: 'a1b2c3' },
    ]);
    expect(sporeHeadline({ agentLine: '  ', observationType: 'trade_off', createdAt: NOW }, NOW)).toEqual({ text: 'Trade-off saved Sep 29', lined: false });
    expect(sporeTags('a, b')).toEqual(['a', 'b']);
    expect(sporeTags('["a","b"]')).toEqual(['a', 'b']);
    expect(typeFacetRows({ gotcha: 2, novel: 1 }).map((row) => row.type).slice(-1)).toEqual(['novel']);
    expect(windowSince('all', NOW)).toBeNull();
    expect(windowSince('week', NOW)).toBe(new Date(2026, 8, 23).getTime());
  });
});
