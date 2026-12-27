import worker from '@myco-server-worker/index.js';
import { captureDocumentTranscript } from '../myco-server/helpers/document-stores.js';
import { publishDocuments } from '@myco-server-worker/ingest/publish.js';
import { asOwner, OWNER_ENV } from '../myco-server/helpers/owner.js';
import { sessionEvidence } from '@myco-server-worker/read/session-evidence.js';
import { TICK_MS, RUNNING_TICK_MS } from '../../packages/myco-server/ui/src/lib/live';
import { encodeCard } from '@goondocks/myco-shared/turn-card';
import { emptyInjectionCounts } from '@myco-server-worker/core/injection.js';
import { memberPost, sqliteEnv } from '../myco-server/helpers/fixtures.js';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';
/**
 * Sessions: the table across every project and within one, and a session's
 * reading page with what came of it, its conversation, its tabs, its raw data
 * and an admin's actions.
 *
 * The clock is held at a fixed afternoon so every instant below sits on the day
 * it names, whatever the machine's own time.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { sessionListPath } from '../../packages/myco-server/ui/src/hooks/use-sessions';
import { displayPrompt, promptDisplay, replyDisplay } from '@goondocks/myco-shared/prompt-text';
import { useTurnCollection } from '../../packages/myco-server/ui/src/hooks/use-turn-collection';
import { PARSERS } from '@myco-server-worker/ingest/parsers/registry.js';
import { promptPreview, PROMPT_PREVIEW_CHARS } from '../../packages/myco-server/ui/src/features/sessions/Turn';
import { parseCard } from '../../packages/myco-server/ui/src/features/sessions/card-text';
import { dayWords } from '@goondocks/myco-shared/time-words';
import { memberFilter, promptAuthor, startedWords, windowBounds } from '../../packages/myco-server/ui/src/features/sessions/words';
import { rawIdsIn } from '../helpers/raw-ids';
import { SEARCH_QUERY_MAX_CHARS } from '@goondocks/myco-shared/search-types';
import { containmentWords } from '../../packages/myco-server/ui/src/features/sessions/Outcomes';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Tuesday, September 29 2026, 16:00 local. */
const NOW = new Date(2026, 8, 29, 16, 0, 0).getTime();
const TODAY = new Date(2026, 8, 29).getTime();

const ADMIN = { sub: '1', login: 'ada', member: { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin' as const } };
const MEMBER = { sub: '2', login: 'lin', member: { id: 'mem_Hn5pC0dJfA9sEu', label: 'Lin', role: 'member' as const } };
const PROJECTS = { projects: [
  { projectId: 'x', name: 'Project X', createdAt: 0, sessionCount: 3, lastActivityAt: NOW },
  { projectId: 'y', name: 'Atlas web', createdAt: 0, sessionCount: 1, lastActivityAt: NOW - HOUR },
] };
const MEMBERS = { members: [
  { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 1 },
  // Joined without a name: the label is only the id, so the filter cannot offer this member without showing it.
  { id: 'mem_Hn5pC0dJfA9sEu', label: 'mem_Hn5pC0dJfA9sEu', role: 'member', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 1 },
  { id: 'mem_harness', label: 'harness', role: 'admin', linked: false, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 0 },
] };

const KEY_TEXT = 'a'.repeat(64);
const KEY_IMG = 'b'.repeat(64);
const KEY_SVG = 'c'.repeat(64);
const KEY_SEG = 'd'.repeat(64);
const BLOB = (key: string) => `/api/projects/x/blobs/${key}?raw=71`;
const P1 = '00000000-0000-7000-8000-000000000001';
const P2 = '00000000-0000-7000-8000-000000000002';
const P3 = '00000000-0000-7000-8000-000000000003';
const P4 = '00000000-0000-7000-8000-000000000004';

/** A session as the server serves it: listed across projects, or read on its own. */
/** The server's default idle close: a row with no end is live this long past its last receipt, as the server sends it. */
const IDLE_CLOSE = 120 * 60_000;
const session = (over: Record<string, unknown> = {}) => withLiveUntil({
  projectId: 'x', sessionId: 's1', machineId: 'mac-1', createdByTokenId: 'mt_0123456789abcdef', firstReceivedAt: NOW - HOUR, lastReceivedAt: NOW - MINUTE,
  agent: 'claude-code', branch: 'main', startedAt: NOW - HOUR, endedAt: null, endedBy: null, endedByLabel: null, originPath: '/repo', startedBy: null, continues: null, parentReason: null,
  memberId: 'mem_q3Vb8xRk2LmT7wYz', memberLabel: 'Ada', runtimeLabel: 'Ada’s studio Mac', runtimeKind: 'cli',
  title: null, summary: null, titledAt: null, label: 's1', promptCount: 2, toolCallCount: 3, activityBuckets: [1, 0, 0, 0, 0, 0, 0, 1],
  ...over,
});
const withLiveUntil = <T extends { endedAt: unknown; lastReceivedAt: unknown }>(row: T) => ({ liveUntil: row.endedAt === null ? (row.lastReceivedAt as number) + IDLE_CLOSE : null, lastActiveAt: row.lastReceivedAt, ...row });
const page = (rows: unknown[], cursor: string | null = null) => Response.json({ rows, cursor });
const counts = { prompts: 1, userPrompts: 1, mycoCalls: 0, toolCalls: 3, failedTools: 0, responses: 1, plans: 0, attachments: 2 };
const NO_OUTCOME = { runs: [], spores: { total: 0, items: [] } };
const DELETABLE = { by: 'you', contents: { subagents: 1, plans: 0, attachments: 2, spores: 3 } };
const detail = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  Response.json({ ...sessionEvidence(String(over.agent ?? 'claude-code'), { turns: Number((extra.counts as typeof counts | undefined)?.prompts ?? counts.prompts), userTurns: Number((extra.counts as typeof counts | undefined)?.userPrompts ?? counts.userPrompts), prompts: counts.prompts, instructionPrompts: counts.userPrompts, userPrompts: counts.userPrompts, replies: counts.responses, toolCalls: counts.toolCalls, failedTools: counts.failedTools, mycoCalls: counts.mycoCalls, filesEdited: 0, toolEvidenceReady: true, nestedToolCalls: 0, plans: counts.plans, attachments: counts.attachments, firstPrompt: null, lastRecordAt: null }), session: session(over), untitled: null, counts: { ...counts, promptEntries: counts.prompts }, release: null, outcome: NO_OUTCOME, deletion: DELETABLE, projectId: 'x', ...extra });

const turn = (over: Record<string, unknown> = {}) => ({
  promptId: P1, origin: 'user', promptKind: null, threadLabel: null, preview: 'Please rename the project card', textChars: 30, blobKey: null,
  createdAt: NOW - 3000, toolCallCount: 1, responseCount: 1, childCount: 0, planCount: 0, attachmentCount: 0,
  headline: null, signal: null, marks: null, failedTools: 0, mycoCalls: 0, toolRollup: null, lead: null, ...over,
});

const originalFetch = globalThis.fetch;
// jsdom lays nothing out, so it has no scrollIntoView; Radix's select calls it as it opens.
(window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
beforeEach(() => { setSystemTime(new Date(NOW)); });
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; setSystemTime(); window.localStorage.clear(); window.sessionStorage.clear(); });

type Routes = Record<string, (init?: RequestInit, url?: URL) => Response | Promise<Response>>;

/** Answers a path with its query first, then the path alone, handing the route the request's URL; anything else is 404. Records every request. */
function server(routes: Routes): { requested: string[] } {
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    requested.push(url.pathname + url.search);
    return routes[url.pathname + url.search]?.(init, url) ?? routes[url.pathname]?.(init, url) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return { requested };
}

const base = (extra: Routes = {}, me: unknown = ADMIN): Routes => ({
  '/auth/me': () => Response.json(dashboardMe(me)),
  '/api/status': () => Response.json({ target: 'bun' }),
  '/api/projects': () => Response.json(PROJECTS),
  '/api/members': () => Response.json(MEMBERS),
  ...extra,
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}{location.search}</div>;
}

function mount(path: string, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /><LocationProbe /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  return client;
}

const location = () => screen.getByTestId('location').textContent;

/** Opens a design-system select by its label and picks one option, the way a person does. */
async function pick(label: string, option: string) {
  fireEvent.click(await screen.findByRole('combobox', { name: new RegExp(`^${label}(?::|$)`) }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
}

/** The agent filter lists more than eight agents, so it is the searchable select: a button naming its value, then a search over the list. */
async function pickAgent(option: string) {
  fireEvent.click(await screen.findByRole('button', { name: /^Agent: / }));
  fireEvent.change(await screen.findByRole('combobox', { name: 'Search agent' }), { target: { value: option } });
  fireEvent.click(await screen.findByRole('option', { name: option }));
}

/** The table's column headings, without the day headings that head each group. */
const columnHeadings = (table: HTMLElement) => within(within(table).getAllByRole('rowgroup')[0]!).getAllByRole('columnheader').map((th) => th.textContent);

/** Visible text carrying a raw id, outside the facts panel and the test's own location probe. */
const rawIdsInPage = (): string[] => rawIdsIn(document.body, ['[data-testid="location"]']);

const listPath = (filters: Parameters<typeof sessionListPath>[0]) => sessionListPath(filters);

describe('the sessions table', () => {
  const LIVE = session({ sessionId: 's1', label: 'Run the parity scenarios', lastReceivedAt: NOW - MINUTE, startedAt: NOW - 42 * MINUTE });
  /** Live now and started the evening before: live sessions older than the first page still show, on top. */
  const LIVE_SINCE_YESTERDAY = session({ sessionId: 's0', projectId: 'y', title: 'Overnight migration', label: 'Overnight migration', startedAt: TODAY - 2 * HOUR - 20 * MINUTE, firstReceivedAt: TODAY - 2 * HOUR - 20 * MINUTE, lastReceivedAt: NOW - 2 * MINUTE });
  const ROWS = [
    LIVE,
    session({ sessionId: 's2', projectId: 'y', agent: 'codex', title: 'Checkout errors name their field', summary: 'Replaced the generic errors.\nAdded tests.', label: 'Checkout errors name their field', startedAt: NOW - 5 * HOUR, endedAt: NOW - 4 * HOUR, promptCount: 12 }),
    session({ sessionId: 's3', agent: 'cursor', title: null, label: 'Untitled session', startedAt: NOW - DAY - HOUR, endedAt: NOW - DAY, memberId: 'mem_harness', memberLabel: 'harness', promptCount: 1 }),
  ];
  /** The live group's read: the sessions the server judges live, under the same filters. */
  const livePath = (filters: Omit<Parameters<typeof sessionListPath>[0], 'state' | 'active' | 'live'>) => sessionListPath({ ...filters, live: true });

  it('lists every project’s sessions at /sessions: the live ones pinned on top, the rest under the day each started, each row opening its session', async () => {
    const { requested } = server(base({
      [listPath({ projectId: null })]: () => page(ROWS),
      [livePath({ projectId: null })]: () => page([LIVE, LIVE_SINCE_YESTERDAY]),
    }));
    mount('/sessions');
    const table = await screen.findByRole('table', { name: 'Sessions' });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Sessions');
    expect(screen.getByText('Every session your agents ran.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Showing: All projects' })).toBeTruthy();
    await waitFor(() => expect(columnHeadings(table)).toEqual(['Session', 'Project', 'Run by', 'Size', 'Started']));
    await waitFor(() => expect(within(table).getAllByRole('rowgroup').slice(1).map((g) => within(g).getAllByRole('row')[0]!.textContent)).toEqual(['Live now', 'Today', 'Yesterday']));
    const groups = within(table).getAllByRole('rowgroup').slice(1);
    const [live, overnight] = within(groups[0]!).getAllByRole('row').slice(1);
    // Live rows carry the chip and their real start; one begun yesterday says since when.
    expect(live!.getAttribute('data-live')).toBe('');
    // The headline is the title alone; the marks follow it.
    expect(within(live!).getByRole('link').textContent).toBe('Run the parity scenarios');
    expect(live!.textContent).toStartWith('Run the parity scenariosLiveUntitled');
    expect(within(live!).getByRole('link').getAttribute('href')).toBe('/p/x/sessions/s1');
    expect(within(live!).getByRole('time').textContent).toBe('15:18');
    expect(within(overnight!).getByRole('time').textContent).toBe('since yesterday 21:40');
    expect(within(table).getAllByRole('time').map((t) => t.textContent)).not.toContain('now');
    // A live row is listed once, in the live group, even when the day's page holds it too.
    expect(within(table).getAllByRole('link', { name: /Run the parity scenarios/ })).toHaveLength(1);
    const ended = within(groups[1]!).getAllByRole('row')[1]!;
    expect(ended.getAttribute('data-live')).toBeNull();
    expect(within(ended).getByRole('link').getAttribute('href')).toBe('/p/y/sessions/s2');
    for (const words of ['Atlas web', 'Codex', '12 prompts', '11:00', 'Replaced the generic errors. Added tests.']) expect(ended.textContent).toContain(words);
    const untitled = within(groups[2]!).getAllByRole('row')[1]!;
    expect(within(untitled).getByRole('link').textContent).toBe('Untitled session');
    expect(untitled.textContent).toContain('Cursor');
    expect(screen.getByText('Showing 4 sessions')).toBeTruthy();
    expect(requested).toContain(listPath({ projectId: null }));
    expect(requested).toContain(livePath({ projectId: null }));
    expect(rawIdsInPage()).toEqual([]);
  });

  it('narrows to one project at /p/:project/sessions, without a Project column, and says which', async () => {
    const { requested } = server(base({ '/api/sessions': () => page([ROWS[0]]) }));
    mount('/p/x/sessions');
    const table = await screen.findByRole('table', { name: 'Sessions' });
    await waitFor(() => expect(columnHeadings(table)).toEqual(['Session', 'Run by', 'Size', 'Started']));
    expect(await screen.findByText('Every session your agents ran in Project X.')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Showing: Project X' })).toBeTruthy());
    expect(requested).toContain('/api/sessions?limit=50&project=x');
    expect(requested).toContain(livePath({ projectId: 'x' }));
  });

  it('asks the server for each filter from the bar, holds them in the URL, and Clear drops them all at once', async () => {
    const { requested } = server(base({ '/api/sessions': () => page(ROWS) }));
    mount('/p/x/sessions');
    await screen.findByRole('table', { name: 'Sessions' });
    const bar = document.querySelector('[data-filter-bar]') as HTMLElement;
    expect(document.querySelectorAll('[data-filter-bar]')).toHaveLength(1);
    // The closed controls show their short words; the lists say them in full.
    expect(within(bar).getByRole('button', { name: 'Agent: Any agent' }).textContent).toBe('Agent');
    expect(within(bar).getAllByRole('combobox').map((c) => [c.getAttribute('aria-label'), c.textContent])).toEqual([['Member', 'Member'], ['State', 'State'], ['Active: any time', 'Active: any time']]);

    await pickAgent('Codex');
    await waitFor(() => expect(location()).toBe('/p/x/sessions?agent=codex'));
    await waitFor(() => expect(requested).toContain(listPath({ projectId: 'x', agent: 'codex' })));

    // Members are offered by name; one known only by an id is left out, and Myco's own account reads "Myco".
    fireEvent.click(screen.getByRole('combobox', { name: /^Member(?::|$)/ }));
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Any member', 'Ada', 'Myco']);
    fireEvent.click(screen.getByRole('option', { name: 'Myco' }));
    await waitFor(() => expect(requested).toContain(listPath({ projectId: 'x', agent: 'codex', member: 'mem_harness' })));

    await pick('State', 'Open');
    // Active today is the sessions running at some point today, whenever they started: the activity window, to tomorrow.
    await pick('Active', 'Active today');
    const everything = listPath({ projectId: 'x', state: 'open', agent: 'codex', member: 'mem_harness', active: { since: TODAY, until: TODAY + DAY } });
    await waitFor(() => expect(requested).toContain(everything));
    expect(new URL(everything, 'https://s').searchParams.get('window')).toBe('activity');
    // Text in the box searches the sessions under the agent and state picked; the list never carries it. Search cannot
    // narrow by member or active period, so it says so, and one click clears those two and searches.
    // The field stops where the server would refuse the search.
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: 'Filter sessions' }).maxLength).toBe(SEARCH_QUERY_MAX_CHARS);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter sessions' }), { target: { value: 'parity' } });
    expect(await screen.findByText('Search can’t narrow sessions by member or when they were active.')).toBeTruthy();
    expect(requested.some((p) => p.includes('/search?'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Clear the member and the active period and search' }));
    await waitFor(() => expect(requested).toContain('/api/projects/x/search?q=parity&type=session&limit=20&status=active&agent=codex&mode=fts'));
    expect(new URLSearchParams(location()!.split('?')[1]).toString()).toBe('agent=codex&state=open&q=parity');
    expect(requested.some((p) => p.startsWith('/api/sessions') && p.includes('q=parity'))).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Clear search and filters' }));
    await waitFor(() => expect(location()).toBe('/p/x/sessions'));
    expect((screen.getByRole('searchbox', { name: 'Filter sessions' }) as HTMLInputElement).value).toBe('');
  });

  it('lists a session started yesterday and live now under Active today, saying since when it ran', async () => {
    const path = listPath({ projectId: null, active: { since: TODAY, until: TODAY + DAY } });
    const ENDED_SINCE_YESTERDAY = session({ sessionId: 's9', title: 'Late-night refactor', label: 'Late-night refactor', startedAt: TODAY - HOUR, firstReceivedAt: TODAY - HOUR, lastReceivedAt: TODAY + HOUR, endedAt: TODAY + HOUR });
    server(base({ [path]: () => page([ENDED_SINCE_YESTERDAY, LIVE_SINCE_YESTERDAY]), [livePath({ projectId: null })]: () => page([LIVE_SINCE_YESTERDAY]) }));
    mount('/sessions?window=today');
    const table = await screen.findByRole('table', { name: 'Sessions' });
    await waitFor(() => expect(table.querySelector('[data-live]')).not.toBeNull());
    expect(within(table.querySelector('[data-live]') as HTMLElement).getByRole('time').textContent).toBe('since yesterday 21:40');
    // Grouped by the day it started; the Started cell says it began before the period.
    const ended = within(table).getByRole('link', { name: 'Late-night refactor' }).closest('tr')!;
    expect(within(ended).getByRole('time').textContent).toBe('since yesterday 23:00');
    expect(within(table).getAllByRole('rowgroup').slice(1).map((g) => within(g).getAllByRole('row')[0]!.textContent)).toEqual(['Live now', 'Yesterday']);
  });

  it('reads the filters a link carries, the branch among them, into the bar and the request', async () => {
    const { requested } = server(base({ '/api/sessions': () => page([]) }));
    mount('/sessions?agent=cursor&state=ended&window=week&branch=main');
    await screen.findByText('No sessions match.');
    expect(requested).toContain(listPath({ projectId: null, state: 'ended', agent: 'cursor', branch: 'main', active: { since: TODAY - 6 * DAY, until: TODAY + DAY } }));
    // An ended list has no live group to ask for.
    expect(requested.some((p) => p.includes('state=open'))).toBe(false);
    expect(screen.getByRole('button', { name: 'Agent: Cursor' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: /^State(?::|$)/ }).textContent).toBe('Ended');
    expect(screen.getByRole('combobox', { name: /^Active(?::|$)/ }).textContent).toBe('Past 7 days');
    expect(document.querySelector('[data-branch-filter]')!.textContent).toContain('main');
    fireEvent.click(screen.getByRole('button', { name: 'Clear the search and filters' }));
    await waitFor(() => expect(location()).toBe('/sessions'));
  });

  it('searches under the agent, branch and state a link carries, and reads the next matches by cursor', async () => {
    const hit = (id: string, title: string) => ({ id, type: 'session', title, preview: '', score: 1, created_at: NOW - HOUR, session_id: id });
    const answer = (results: unknown[], cursor: string | null) => Response.json({ hits: results, mode: 'fts', provider_unavailable: false, coverage: { state: 'ready', pendingBlobs: 0, horizon: null }, partial: false, asOf: 0, nextCursor: cursor });
    const first = '/api/projects/x/search?q=cobalt&type=session&limit=20&status=completed&agent=codex&branch=fix&mode=fts';
    const { requested } = server(base({
      '/api/sessions': () => page([]),
      [first]: () => answer([hit('s_fix', 'Cobalt fix on codex')], 'c1'),
      [`${first.replace('&mode=fts', '&cursor=c1&mode=fts')}`]: () => answer([hit('s_fix_2', 'Second cobalt fix')], null),
    }));
    mount('/p/x/sessions?agent=codex&branch=fix&state=ended&q=cobalt');
    expect(await screen.findByText('Cobalt fix on codex')).toBeTruthy();
    expect(requested).toContain(first);
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('Second cobalt fix')).toBeTruthy();
    expect(requested).toContain(first.replace('&mode=fts', '&cursor=c1&mode=fts'));
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('says a project with no sessions has none yet', async () => {
    server(base({ '/api/sessions': () => page([]) }));
    mount('/p/x/sessions');
    expect(await screen.findByText('No sessions yet. Sessions appear here as your agents capture them.')).toBeTruthy();
  });

  it('answers a project that does not exist with not found', async () => {
    server(base({ '/api/sessions': () => page([]) }));
    mount('/p/nope/sessions');
    expect(await screen.findByText('Not found')).toBeTruthy();
  });

  it('pages with Show more, keeping the filters on the next page, and lists a session the order revised onto two pages once', async () => {
    const first = [session({ sessionId: 'a', title: 'session a', startedAt: NOW - 1000, endedAt: NOW }), session({ sessionId: 'b', title: 'session b', startedAt: NOW - 2000, endedAt: NOW })];
    const second = [session({ sessionId: 'b', title: 'session b refined', startedAt: NOW - 4000, endedAt: NOW }), session({ sessionId: 'c', title: 'session c', startedAt: NOW - 5000, endedAt: NOW })];
    const path = listPath({ projectId: 'x', agent: 'codex' });
    const { requested } = server(base({ [path]: () => page(first, 'c1'), [`${path}&cursor=c1`]: () => page(second), '/api/sessions': () => page([]) }));
    mount('/p/x/sessions?agent=codex');
    expect(await screen.findByText('session a')).toBeTruthy();
    expect(screen.getByText('Showing 2 sessions')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(screen.getByText('session c')).toBeTruthy());
    // The next page is the same read with its cursor: the agent rides along.
    const cursorRead = new URL(requested.find((p) => p.includes('cursor=c1'))!, 'https://s').searchParams;
    expect([cursorRead.get('agent'), cursorRead.get('project')]).toEqual(['codex', 'x']);
    expect(screen.queryAllByText('session b')).toHaveLength(0);
    expect(screen.queryAllByText('session b refined')).toHaveLength(1);
    expect(screen.getByText('Showing 3 sessions')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('reads the live group again when capture arrives or its first session falls quiet, and the pages below when capture or a run moves', async () => {
    server(base({ '/api/sessions': () => page(ROWS), [livePath({ projectId: 'x' })]: () => page([LIVE]) }));
    const client = mount('/p/x/sessions');
    await waitFor(() => expect(document.querySelector('[data-live]')).not.toBeNull());
    type Polled = { refetchInterval?: number | false | ((q: unknown) => number | false); refetchIntervalInBackground?: boolean };
    const interval = (query: { options: unknown }) => {
      const { refetchInterval } = query.options as Polled;
      return typeof refetchInterval === 'function' ? refetchInterval(query) : refetchInterval ?? false;
    };
    const live = client.getQueryCache().findAll({ queryKey: ['sessions', 'live'] })[0]!;
    const quietIn = interval(live);
    expect(typeof quietIn === 'number' && quietIn > 0 && quietIn <= IDLE_CLOSE).toBe(true);
    expect((live.options as Polled).refetchIntervalInBackground).toBe(false);
    expect(live.meta?.follows).toEqual(['sessions']);
    const pages = client.getQueryCache().findAll({ queryKey: ['sessions', 'x'] })[0]!;
    expect(interval(pages)).toBe(false);
    expect(pages.meta?.follows).toEqual(['sessions', 'runs']);
    cleanup();

    server(base({ '/api/sessions': () => page(ROWS.slice(1)), [livePath({ projectId: 'x' })]: () => page([]) }));
    const quiet = mount('/p/x/sessions');
    await screen.findByRole('table', { name: 'Sessions' });
    await waitFor(() => expect(quiet.getQueryCache().findAll({ queryKey: ['sessions', 'live'] })[0]!.state.status).toBe('success'));
    expect(interval(quiet.getQueryCache().findAll({ queryKey: ['sessions', 'live'] })[0]!)).toBe(false);
  });

  it('bounds each Active period by day boundaries, to the start of tomorrow, so the request holds still while the day lasts', () => {
    expect([windowBounds('all', NOW), windowBounds('today', NOW), windowBounds('week', NOW), windowBounds('month', NOW)])
      .toEqual([null, { since: TODAY, until: TODAY + DAY }, { since: TODAY - 6 * DAY, until: TODAY + DAY }, { since: TODAY - 29 * DAY, until: TODAY + DAY }]);
    expect(windowBounds('today', NOW + 3 * HOUR)).toEqual({ since: TODAY, until: TODAY + DAY });
    expect([startedWords(NOW - HOUR, TODAY, NOW), startedWords(TODAY - 2 * HOUR - 20 * MINUTE, TODAY, NOW), startedWords(TODAY - 3 * DAY, TODAY, NOW)])
      .toEqual(['15:00', 'since yesterday 21:40', 'since Sep 26, 00:00']);
    // A member named in the URL whom the list does not know is kept, so the bar never drops the pick.
    expect(memberFilter([], 'lin').options.map((o) => o.label)).toEqual(['Any member', 'lin']);
    // Two people of one name are two choices, told apart by when they joined, or numbered for a reader who is not told.
    const joined = (id: string, revokedAt: number | null = null) => ({ id, label: 'Ada', createdAt: TODAY, revokedAt });
    const choices = (members: Parameters<typeof memberFilter>[0]) => memberFilter(members, 'all').options.slice(1).map((o) => [o.value, o.label]);
    expect(choices([joined('mem_1'), joined('mem_2', NOW)])).toEqual([['mem_1', `Ada (joined ${dayWords(TODAY)})`], ['mem_2', 'Ada (removed)']]);
    expect(choices([{ id: 'mem_1', label: 'Ada' }, { id: 'mem_2', label: 'Ada' }])).toEqual([['mem_1', 'Ada (1)'], ['mem_2', 'Ada (2)']]);
    expect(choices([joined('mem_1', NOW), joined('mem_2', NOW)])).toEqual([['mem_1', 'Ada (removed, 1)'], ['mem_2', 'Ada (removed, 2)']]);
  });
});

describe('deleting several of one’s own sessions', () => {
  const mine = [1, 2, 3].map((n) => session({ sessionId: `own-${n}`, title: `Own ${n}`, memberId: MEMBER.member.id, endedAt: NOW - MINUTE, ...(n === 3 ? { projectId: 'y' } : {}) }));
  const answers = (asked: unknown[], failures = 0): Routes => {
    const delivery = (projectId: string): Routes[string] => (init, url) => {
      if (init?.method !== 'POST') return Response.json({ own: projectId === 'y' ? [] : url!.searchParams.getAll('session'), shared: projectId === 'y' ? 1 : 0, absent: 0, contents: { subagents: 1, plans: 0, attachments: 0, spores: 2 } });
      asked.push([projectId, JSON.parse(String(init.body))]);
      if (asked.length <= failures) return new Response(null, { status: 503 });
      return Response.json({ deleted: 2, shared: 0, absent: 0 }, { status: 202 });
    };
    return base({ '/api/sessions': (_init, url) => page(url!.searchParams.get('live') === null && url!.searchParams.get('member') === MEMBER.member.id ? mine : []),
      '/api/projects/x/own-sessions/deletion': delivery('x'), '/api/projects/y/own-sessions/deletion': delivery('y') }, MEMBER);
  };

  it('is offered on one’s own list alone, asks once, and says how many were deleted and why the others were not', async () => {
    const asked: unknown[] = [];
    server(answers(asked, 1));
    mount(`/sessions?member=${ADMIN.member.id}`);
    await screen.findByText('No sessions match.');
    expect(screen.queryByText('Select the sessions you want to delete.')).toBeNull();
    cleanup();

    mount(`/sessions?member=${MEMBER.member.id}`);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Own 1' }));
    expect(location()).toBe(`/sessions?member=${MEMBER.member.id}`);
    expect(screen.getByText('1 session selected.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Select all shown' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete the selected sessions?' });
    const confirm = await within(dialog).findByRole('button', { name: 'Permanently delete 2 sessions' });
    expect(dialog.querySelector('[data-delete-goes]')!.textContent).toBe('Deleted: their conversations and 2 sub-agents.');
    expect(dialog.querySelector('[data-delete-stays]')!.textContent).toContain('4 spores learned from them');
    const why = '1 session can’t be deleted here, because somebody else may have a part in it. Ask an admin.';
    expect(dialog.querySelector('[data-delete-kept]')!.textContent).toBe(why);
    fireEvent.click(confirm);
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Not every deletion could be confirmed. Try again to finish.');
    fireEvent.click(confirm);
    expect((await screen.findByText(`2 sessions deleted. ${why}`)).getAttribute('role')).toBe('status');
    // Only what the person was shown goes: the session that was to stay is not even named.
    expect(asked.slice(1)).toEqual([['x', { sessionIds: ['own-1', 'own-2'] }]]);
    expect(screen.getByRole('checkbox', { name: 'Select Own 1' }).matches(':checked')).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Own 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    expect(await screen.findByRole('button', { name: 'Permanently delete 1 session' }), 'the next choice is counted anew').toBeTruthy();
  });
});

describe('the session reading page', () => {
  it('names whose prompts they are: the reader only for their own', () => {
    const by = (memberId: string | null, memberLabel: string | null, viewer: string | null) => promptAuthor({ memberId, memberLabel }, viewer);
    expect([by('mem_1', 'Ada', 'mem_1'), by('mem_1', 'Ada', 'mem_2'), by('mem_1', 'Ada', null), by('mem_3', 'mem_3', 'mem_1'), by(null, null, null)]).toEqual(['you', 'Ada', 'Ada', 'a member', 'a member']);
  });

  const OUTCOME = {
    runs: [
      { runId: 'run_a2c4e6f801', task: 'extract-curate', status: 'completed', result: 'produced', startedAt: NOW - 50 * MINUTE, completedAt: NOW - 42 * MINUTE, readAt: NOW - 49 * MINUTE, target: false, titled: false, spores: 2 },
      { runId: 'run_4f1c9a2e7b', task: 'extract-curate', status: 'failed', result: 'failed_with_output', startedAt: NOW - 70 * MINUTE, completedAt: NOW - 64 * MINUTE, readAt: null, target: false, titled: false, spores: 1 },
      { runId: 'run_7d1e2f3b51', task: 'title-summary', status: 'completed', result: 'produced', startedAt: NOW - 80 * MINUTE, completedAt: NOW - 79 * MINUTE, readAt: NOW - 80 * MINUTE, target: true, titled: true, spores: 0 },
      { runId: 'run_0ld7171e00', task: 'title-summary', status: 'completed', result: 'unchanged', startedAt: NOW - 3 * DAY, completedAt: NOW - 3 * DAY + MINUTE, readAt: null, target: true, titled: false, spores: 0 },
    ],
    spores: { total: 12, items: [
      { id: 'sp1', observationType: 'gotcha', status: 'active', agentLine: 'A reserved test port races the ephemeral fallback.', sessionId: 's1', createdAt: NOW - 42 * MINUTE, runId: 'run_a2c4e6f801' },
      { id: 'sp2', observationType: 'bug_fix', status: 'active', agentLine: null, sessionId: 's1', createdAt: NOW - 43 * MINUTE, runId: null },
    ] },
  };

  const familySession = (sessionId: string, label: string, over: Record<string, unknown> = {}) => ({
    sessionId, label, title: label, agent: 'codex', startedAt: NOW - 2 * HOUR, endedAt: NOW - HOUR, lastActiveAt: NOW - HOUR, ...over,
  });
  /** The fixture session started by a coordinator, starting a reviewer, and continued by a later session; one sub-agent ran inside it. */
  const FAMILY = {
    session: familySession('s1', 'Flaky test port collision fixed'),
    startedBy: { outside: false, sessionId: 'coordinator' }, continues: null, continued: null,
    chain: [{ relation: 'started_by', session: familySession('coordinator', 'Release checks coordinated', { agent: 'claude-code', endedAt: null, lastActiveAt: NOW - MINUTE }) }],
    chainEnd: 'root', chainEndRelation: null, of: 's1',
    children: [
      { relation: 'started_by', session: familySession('reviewer', 'Port allocation reviewed', { startedAt: NOW - 90 * MINUTE }) },
      { relation: 'continues', session: familySession('continued', 'Port fix continued', { startedAt: NOW - 80 * MINUTE, endedAt: null }) },
    ],
    cursor: null,
    threads: { rows: [{ id: 'thread-1', source: 'transcript', label: 'Explore', at: NOW - 100 * MINUTE }], more: false },
  };
  /** A session whose lead is not a live session of this Project: the one marker, whatever the reason. */
  const OUTSIDE_FAMILY = {
    ...FAMILY, startedBy: { outside: true }, chain: [], chainEnd: 'outside', chainEndRelation: 'started_by', children: [], threads: { rows: [], more: false },
  };

  const routes = (over: Routes = {}, me: unknown = ADMIN): Routes => base({
    '/api/projects/x/sessions/s1': () => detail({ title: 'Flaky test port collision fixed', summary: 'The test reserved a fixed port.\nIt now asks the kernel for one.', endedAt: NOW - 20 * MINUTE }, { outcome: OUTCOME, setAside: { invalid_json: 2 }, release: { state: 'released', confidence: 'high', ref: 'refs/tags/v1.2.0', reason: null, checkedAt: NOW, latestCheck: null } }),
    '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([
      turn({ promptId: P1, preview: `Please rename the project card ${'x'.repeat(130)}`, textChars: 30_000, toolCallCount: 1, responseCount: 1 }),
      turn({ promptId: P3, preview: null, textChars: null, blobKey: KEY_TEXT, toolCallCount: 2, responseCount: 0, childCount: 1, createdAt: NOW - 1000 }),
    ]),
    '/api/projects/x/sessions/s1/turns?origins=agent_dispatch%2Chook_injected%2Csystem%2Cunknown%2Cuser&limit=200&order=desc': () => page([
      turn({ promptId: P1, preview: 'Please rename the project card', toolCallCount: 1, responseCount: 1 }),
      turn({ promptId: P2, origin: 'system', preview: '<system-reminder>injected</system-reminder>', textChars: 40, toolCallCount: 0, responseCount: 0, createdAt: NOW - 2000 }),
      turn({ promptId: P3, preview: null, textChars: null, blobKey: KEY_TEXT, toolCallCount: 2, responseCount: 0, childCount: 1, createdAt: NOW - 1000 }),
    ]),
    [`/api/projects/x/sessions/s1/turns?origins=user,system,agent_dispatch,hook_injected,unknown&turn=${P1}`]: () => page([turn({ promptId: P1 })]),
    [`/api/projects/x/sessions/s1/turns?origins=user,system,agent_dispatch,hook_injected,unknown&turn=${P2}`]: () => page([turn({ promptId: P2, origin: 'system' })]),
    [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({
      prompt: { promptId: P1, origin: 'user', promptKind: null, parentPromptId: null, threadLabel: null, text: `Please rename the project card ${'x'.repeat(130)}\n\nAnd the rest of a long prompt.`, blobKey: null, createdAt: NOW - 3000 },
      responses: [{ responseId: 'r1', promptId: P1, text: 'done', blobKey: null, createdAt: NOW - 1000, orderedAt: NOW - 1000 }],
      attachments: [
        { attachmentId: 'a1', promptId: P1, blobKey: KEY_IMG, mediaType: 'image/png', byteSize: 1234, description: 'a screenshot', createdAt: NOW, orderedAt: NOW },
        { attachmentId: 'turn-file', promptId: P1, blobKey: KEY_SVG, mediaType: 'image/svg+xml', byteSize: 99, description: 'a turn diagram', createdAt: NOW, orderedAt: NOW },
      ],
      plans: [], injection: null, children: [],
    }),
    [`/api/projects/x/sessions/s1/turns/${P4}`]: () => Response.json({
      prompt: { promptId: P4, origin: 'user', promptKind: null, parentPromptId: P3, threadLabel: 'reviewer', text: 'steer it left', blobKey: null, createdAt: NOW - 900 },
      responses: [{ responseId: 'r2', promptId: P4, text: 'steered', blobKey: null, createdAt: NOW - 800 }], attachments: [], plans: [], injection: null, children: [],
    }),
    [`/api/projects/x/sessions/s1/turns/${P3}`]: () => Response.json({
      prompt: { promptId: P3, origin: 'user', promptKind: null, parentPromptId: null, threadLabel: null, text: null, blobKey: KEY_TEXT, createdAt: NOW - 1000 },
      responses: [], attachments: [], plans: [], injection: null,
      children: [{ prompt: { promptId: P4, origin: 'user', promptKind: null, parentPromptId: P3, threadLabel: 'reviewer', text: 'steer it left', blobKey: null, createdAt: NOW - 900 }, responses: [{ responseId: 'r2', promptId: P4, text: 'steered', blobKey: null, createdAt: NOW - 800, orderedAt: NOW - 800 }], toolCallCount: 0 }],
    }),
    [`/api/projects/x/sessions/s1/turns/${P1}/tool-calls?limit=200`]: () => page([
      { toolCallId: 't1', promptId: P1, toolName: 'Write', mycoTool: null, mycoOp: null, inputPreview: 'x'.repeat(20), inputBytes: 190_000, inputTruncated: true, inputBlobKey: null, outputPreview: 'wrote it', outputBlobKey: null, success: false, outcome: 'failed', errorMessage: 'disk full', durationMs: 42, filesAffected: '["/repo/a.ts"]', createdAt: NOW - 2000, orderedAt: NOW - 2000 },
    ]),
    '/api/projects/x/sessions/s1/plans': () => page([]),
    '/api/projects/x/sessions/s1/family': () => Response.json(FAMILY),
    '/api/projects/x/sessions/s1/unplaced': () => page([]),
    '/api/projects/x/sessions/s1/context-injections': () => page(['cortex', 'cortex:', 'cortex:'].map((kind, index) => ({
      key: String(index), kind, createdAt: NOW - HOUR, orderedAt: NOW - HOUR, delivery: null,
    }))),
    '/api/projects/x/sessions/s1/attachments': () => page([
      { attachmentId: 'a1', promptId: P1, blobKey: KEY_IMG, mediaType: 'image/png', byteSize: 1234, description: 'a screenshot', createdAt: NOW, orderedAt: NOW },
      { attachmentId: 'a3', promptId: '00000000-0000-7000-8000-000000000009', blobKey: KEY_IMG, mediaType: 'image/png', byteSize: 10, description: 'on a steering prompt', createdAt: NOW, orderedAt: NOW },
      { attachmentId: 'a2', promptId: null, blobKey: KEY_SVG, mediaType: 'image/svg+xml', byteSize: 99, description: 'a diagram', createdAt: NOW, orderedAt: NOW },
    ]),
    '/api/projects/x/sessions/s1/transcript': () => Response.json(transcriptPayload()),
    [`/api/projects/x/processed/prompt/${P3}`]: () => new Response('{"a":1}', { headers: { 'content-type': 'text/plain; charset=utf-8' } }),
    '/api/projects/x/sessions/s1/artifacts': () => Response.json({ rows: [], cursor: null }),
    ...over,
  }, me);

  /** Every transcript the session holds, each carrying its own segments. */
  const transcriptPayload = () => {
    const segments = [
      { baseOffset: 0, length: 4_000_000, blobKey: KEY_SEG, createdAt: NOW - 3000 },
      { baseOffset: 4_000_000, length: 3_340_032, blobKey: KEY_SEG, createdAt: NOW },
    ];
    const primary = {
      transcriptId: 'tx1', sessionId: 's1', machineId: 'mac-1', agent: 'claude-code', originPath: '/repo/.claude/s1.jsonl',
      size: 7_340_032, segmentCount: 2, firstReceivedAt: NOW - 3000, lastReceivedAt: NOW,
      role: 'primary', parsedOffset: 7_340_032, parsedAt: NOW, fidelity: 'full', parseError: null, parseFailedAt: null, segments,
    };
    return { transcript: primary, transcripts: [primary], segments };
  };

  it('explains an unsummarized turn when its session was not learned', async () => {
    server(routes({ '/api/projects/x/sessions/s1': () => detail({}, { learningAgedOutAt: NOW }) }));
    mount('/p/x/sessions/s1');
    expect(await screen.findByText('Not summarized because this session was not learned.')).toBeTruthy();
    expect(screen.getAllByText('Not summarized: this session was not learned').length).toBeGreaterThan(0);
    expect(screen.queryByText('Waiting for Myco to summarize this turn.')).toBeNull();
    expect(screen.queryByText('Not summarized yet')).toBeNull();
  });

  it('reads records not placed on a turn only when their disclosure opens, including a session with no prompts', async () => {
    const { requested } = server(routes({
      '/api/projects/x/sessions/s1/turns': () => page([]),
      '/api/projects/x/sessions/s1/unplaced-records': () => page([{ key: 'tool:a', kind: 'tool', id: 'a', label: 'Shell', createdAt: NOW, failed: true }]),
      '/api/projects/x/sessions/s1/unplaced': () => page([{ key: 'receipt:b', kind: 'receipt', id: 'b', label: 'Context received', createdAt: NOW }]),
    }));
    mount('/p/x/sessions/s1?about=1');
    const disclosure = await screen.findByRole('button', { name: 'Not placed on a turn' });
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(requested.some(path => path.includes('/unplaced'))).toBe(false);
    fireEvent.click(disclosure);
    const unplaced = await screen.findByRole('region', { name: 'Not placed on a turn' });
    expect(within(within(unplaced).getByRole('list', { name: 'Conversation records' })).getByText('Shell · failed')).toBeTruthy();
    expect(within(unplaced).getByText('Context received')).toBeTruthy();
    expect(screen.getAllByText('Not placed on a turn')).toHaveLength(1);
    expect(within(unplaced).getByText('These records belong to this session. No turn in this session matches them.')).toBeTruthy();
    expect(requested.filter(path => path.includes('/unplaced'))).toHaveLength(2);
  });

  it('leads with the title, summary and counts, and keeps the facts, what came of it and the raw data in a panel, showing no raw id', async () => {
    const { requested } = server(routes());
    mount('/p/x/sessions/s1');
    const title = await screen.findByRole('heading', { level: 1 });
    expect(title.textContent).toBe('Flaky test port collision fixed');
    expect(screen.getByText('2 records from this session’s transcripts were read and not shown in full (they are malformed).')).toBeTruthy();
    // The page names its project in the scope switcher beside its breadcrumbs.
    const scope = screen.getByRole('button', { name: 'Showing: Project X' });
    fireEvent.keyDown(scope, { key: 'Enter' });
    const scopes = await screen.findByRole('menu', { name: /^Showing: / });
    // "All projects" leads to the list across every project, and says it leaves this page.
    expect(scopes.querySelector('[data-scope-option="all"]')!.textContent).toBe('All projectsLeaves this page for the list across every project.');
    expect(scopes.querySelector('[data-scope-all-reason]')).toBeNull();
    fireEvent.keyDown(scopes, { key: 'Escape' });
    const page = document.querySelector('[data-session-page]')!;
    const summary = page.querySelector('[data-summary]')!;
    expect(summary.textContent).toBe('The test reserved a fixed port.\nIt now asks the kernel for one.');
    // The summary comes before the tabs.
    const tabs = screen.getByRole('tablist', { name: 'What the session holds' });
    expect(summary.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(tabs).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Conversation', 'Agent activity', 'Outcomes', 'Spores12', 'Plans', 'Files', 'Family']);
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' }).textContent).toBe('SessionsProject X');
    expect(page.querySelector('[data-facts]')).toBeNull();
    expect(requested.some((path) => path.includes('/family'))).toBe(false);
    // The facts, in words; the id is only copied.
    fireEvent.click(screen.getByRole('button', { name: 'About this session' }));
    await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?about=1'));
    const about = await screen.findByRole('dialog', { name: 'About this session' });
    const factText = about.querySelector('[data-facts]')!.textContent!;
    for (const words of ['Project X', 'Claude Code', 'Ada’s studio Mac', 'Ada', 'main', '/repo', 'Released · v1.2.0', '1 turn · 1 prompt entry · 3 tool calls · 1 reply']) expect(factText).toContain(words);
    expect(within(about).getByRole('button', { name: 'Copy session id' })).toBeTruthy();
    expect(factText).not.toContain('s1');
    expect(await within(about).findByText('Myco gave this session the project’s instructions when it started')).toBeTruthy();
    const raw = within(about).getByRole('region', { name: 'Raw data' });
    expect(within(raw).getByRole('button', { name: 'Raw data' }).getAttribute('aria-expanded')).toBe('false');
    expect(rawIdsInPage()).toEqual([]);
    fireEvent.click(within(about).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(location()).toBe('/p/x/sessions/s1'));
    // The newest typed turn is open, and only its body has been read.
    expect(await screen.findByTestId(`turn-${P1}`)).toBeTruthy();
    expect(requested.filter((path) => /\/turns\/[^?]+$/.test(path))).toEqual([`/api/projects/x/sessions/s1/turns/${P1}`]);
  });

  it('copies the resume command the server words, verbatim, and offers none when the session can’t be resumed', async () => {
    const line = "cd '/Users/ada/it'\\''s repo' && claude --resume 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    const copied: string[] = [];
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
    try {
      server(routes({ '/api/projects/x/sessions/s1': () => detail({ title: 'Flaky test port collision fixed' }, { unplacedToolCalls: 4, resume: { command: 'claude --resume 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', line } }) }));
      mount('/p/x/sessions/s1?about=1');
      const facts = await screen.findByRole('dialog', { name: 'About this session' });
      fireEvent.click(within(facts).getByRole('button', { name: 'Not placed on a turn' }));
      expect(within(facts).getByText('4 tool calls without a matching turn. The session’s failed count leaves them out.')).toBeTruthy();
      const copy = await within(facts).findByRole('button', { name: 'Copy resume command' });
      expect(copy.closest('[data-facts]')).not.toBeNull();
      fireEvent.click(copy);
      await waitFor(() => expect(copied).toEqual([line]));
      expect(facts.textContent).not.toContain('claude --resume');
      cleanup();
      server(routes({ '/api/projects/x/sessions/s1': () => detail({ title: 'Flaky test port collision fixed', lastActiveAt: NOW - HOUR }, { resume: null }) }));
      mount('/p/x/sessions/s1?about=1');
      await screen.findByRole('button', { name: 'Copy session id' });
      expect(screen.queryByRole('button', { name: 'Copy resume command' })).toBeNull();
      // No end was sent and nothing recorded for an hour: it went quiet, and the header says so instead of Live.
      expect(document.querySelector('[data-facts]')!.textContent).toContain('Went quietLast heard');
      expect(document.querySelector('[data-session-state="quiet"]')!.textContent).toMatch(/^Last active \d\d:\d\d · no end reported$/);
    } finally {
      if (clipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard'); else Object.defineProperty(navigator, 'clipboard', clipboard);
    }
  });

  it('lists the sessions it started and the sub-agents inside it on Agent activity, each session opening its page and a sub-agent opening nothing', async () => {
    server(routes());
    mount('/p/x/sessions/s1?tab=activity');
    const list = await screen.findByRole('list', { name: 'Agent activity' });
    const [reviewer, continued, thread] = within(list).getAllByRole('listitem');
    expect(reviewer!.textContent).toContain('Started by this session');
    expect(within(reviewer!).getByRole('link', { name: /Port allocation reviewed/ }).getAttribute('href')).toBe('/p/x/sessions/reviewer');
    expect(continued!.textContent).toContain('Continues this session');
    expect(thread!.textContent).toContain('Sub-agent');
    expect(within(thread!).queryByRole('link')).toBeNull();
    expect(screen.queryByRole('combobox', { name: /^Type(?::|$)/ })).toBeNull();
    expect(rawIdsInPage()).toEqual([]);
  });

  it('names who started it and what it continues under the heading and in the facts, counts each kind of child, and draws the family with the session marked', async () => {
    server(routes({
      '/api/projects/x/sessions/s1/family': () => Response.json({ ...FAMILY, continues: { outside: false, sessionId: 'prior' }, continued: familySession('prior', 'First port fix attempt') }),
      '/api/projects/x/sessions/s1': () => detail({ title: 'Flaky test port collision fixed', startedBy: { outside: false, sessionId: 'coordinator' } }),
      '/api/projects/x/sessions/s1/invocations': () => Response.json({ rows: [{ keyId: 'sender', traceId: 'trace', spanId: 'span', keyLabel: 'Planner', serviceName: 'Dispatch service', agentName: 'Reviewer', startAt: NOW - MINUTE, endAt: NOW }], nextCursor: null }),
    }));
    mount('/p/x/sessions/s1?about=1');
    const line = await screen.findByText((_, node) => node?.tagName === 'P' && node.textContent === 'Started by Release checks coordinated');
    expect((line as HTMLElement).querySelector('a')!.getAttribute('href')).toBe('/p/x/sessions/coordinator');
    const facts = await screen.findByRole('dialog', { name: 'About this session' });
    expect((await within(facts).findByRole('link', { name: 'Release checks coordinated' })).getAttribute('href')).toBe('/p/x/sessions/coordinator');
    expect((await within(facts).findByRole('link', { name: 'First port fix attempt' })).getAttribute('href')).toBe('/p/x/sessions/prior');
    expect(facts.textContent).toContain('Ran inside it1 sub-agent');
    // It started one session and another continues it: each counted as what it is.
    expect(facts.textContent).toContain('Started1 session');
    expect(facts.textContent).toContain('Continued by1 session');
    fireEvent.click(within(facts).getAllByRole('link', { name: '1 session' })[0]!);
    await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?tab=family'));
    const family = await screen.findByRole('list', { name: 'Family' });
    const lanes = within(family).getAllByRole('listitem');
    expect(lanes.map((lane) => lane.querySelector(':scope > div')!.textContent)).toEqual([
      expect.stringContaining('Release checks coordinated'),
      expect.stringContaining('Flaky test port collision fixed'),
      expect.stringContaining('Port allocation reviewed'),
      expect.stringContaining('Port fix continued'),
    ]);
    expect(lanes[1]!.textContent).toContain('Started by Release checks coordinated');
    expect(lanes[2]!.textContent).toContain('Started by it');
    expect(lanes[3]!.textContent).toContain('Continues it');
    expect(lanes[0]!.textContent).toContain('– Live');
    const also = screen.getByText((_, node) => node?.tagName === 'P' && node.textContent === 'This session also continues First port fix attempt.');
    expect(also.querySelector('a')!.getAttribute('href')).toBe('/p/x/sessions/prior');
    const current = family.querySelector('[aria-current="true"]')!;
    expect(current.textContent).toContain('This session');
    expect(within(current as HTMLElement).queryByRole('link')).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Sub-agents inside this session' })).getByText(/Explore/)).toBeTruthy();
    const reports = screen.getByRole('region', { name: 'Reports from launchers' });
    expect((await within(reports).findByRole('region', { name: 'Session invocations' })).textContent).toContain('Planner · Dispatch service · Reviewer');
    expect(rawIdsInPage()).toEqual([]);
    fireEvent.click(within(family).getByRole('link', { name: 'Port allocation reviewed' }));
    await waitFor(() => expect(location()).toBe('/p/x/sessions/reviewer'));
  });

  it('reads the siblings only when asked, through the session\'s own family, counts children as a lower bound when more pages follow, and never counts a continuation as started', async () => {
    const { requested } = server(routes({
      '/api/projects/x/sessions/s1/family': (_init, url) => url!.searchParams.get('of') === 'coordinator'
        ? Response.json({ ...FAMILY, of: 'coordinator', children: [{ relation: 'started_by', session: familySession('sibling', 'Docs updated') }], threads: null })
        : Response.json({ ...FAMILY, cursor: 'next' }),
    }));
    mount('/p/x/sessions/s1?tab=family');
    await screen.findByRole('list', { name: 'Family' });
    expect(requested.some((path) => path.includes('of='))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Other sessions after Release checks coordinated' }));
    const beside = await screen.findByRole('list', { name: 'Sessions beside this one' });
    expect(within(beside).getByRole('link', { name: 'Docs updated' }).getAttribute('href')).toBe('/p/x/sessions/sibling');
    expect(requested).toContain('/api/projects/x/sessions/s1/family?of=coordinator');
    cleanup();
    server(routes({ '/api/projects/x/sessions/s1/family': () => Response.json({ ...FAMILY, cursor: 'next' }) }));
    mount('/p/x/sessions/s1?about=1');
    const facts = await screen.findByRole('dialog', { name: 'About this session' });
    expect((await within(facts).findAllByRole('link', { name: '1 session or more' })).map((link) => link.getAttribute('href'))).toEqual(['/p/x/sessions/s1?tab=family', '/p/x/sessions/s1?tab=family']);
    cleanup();
    // Only continuations: nothing is "Started", and the pager calls them sessions after it.
    server(routes({ '/api/projects/x/sessions/s1/family': () => Response.json({ ...FAMILY, children: [FAMILY.children[1]], cursor: 'next' }) }));
    mount('/p/x/sessions/s1?about=1');
    const only = await screen.findByRole('dialog', { name: 'About this session' });
    expect(await within(only).findByRole('link', { name: '1 session or more' })).toBeTruthy();
    expect(only.textContent).toContain('Continued by1 session or more');
    expect(only.textContent).not.toMatch(/Started\d/);
  });

  it('shows a failed family read with a retry, and keeps loaded facts through a failed refresh', async () => {
    let fail = true;
    server(routes({ '/api/projects/x/sessions/s1/family': () => fail ? new Response(null, { status: 500 }) : Response.json(FAMILY) }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount('/p/x/sessions/s1?about=1', client);
    const facts = await screen.findByRole('dialog', { name: 'About this session' });
    expect((await within(facts).findByText('Could not be read')).closest('[data-facts]')).not.toBeNull();
    fail = false;
    fireEvent.click(within(facts).getByRole('button', { name: 'Retry' }));
    expect(await within(facts).findAllByRole('link', { name: '1 session' })).toHaveLength(2);
    expect(within(facts).queryByText('Could not be read')).toBeNull();
    fail = true;
    await act(async () => { await client.refetchQueries({ queryKey: ['session-family', 'x', 's1'] }); });
    // The failure reaches the screen, and the facts read before stay beside it.
    expect(await within(facts).findByText('Couldn’t refresh the family; showing what was read before.')).toBeTruthy();
    expect(within(facts).getAllByRole('link', { name: '1 session' })).toHaveLength(2);
    expect(within(facts).getByRole('link', { name: 'Release checks coordinated' })).toBeTruthy();
  });

  it('keeps the loaded family through a failed "Show more", says the next page failed, and reads it on retry', async () => {
    let fail = true;
    server(routes({
      '/api/projects/x/sessions/s1/family': (_init, url) => url!.searchParams.get('cursor') === null ? Response.json({ ...FAMILY, cursor: 'next' })
        : fail ? new Response(null, { status: 503 })
        : Response.json({ ...FAMILY, children: [{ relation: 'started_by', session: familySession('later', 'Later check') }], cursor: null, threads: null }),
    }));
    mount('/p/x/sessions/s1?tab=family');
    await screen.findByRole('list', { name: 'Family' });
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('Couldn’t read more of the family.')).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Family' })).getByRole('link', { name: 'Port allocation reviewed' })).toBeTruthy();
    fail = false;
    fireEvent.click(within(screen.getByText('Couldn’t read more of the family.').closest('[role="alert"]') as HTMLElement).getByRole('button', { name: 'Retry' }));
    expect(await within(screen.getByRole('list', { name: 'Family' })).findByRole('link', { name: 'Later check' })).toBeTruthy();
    expect(screen.queryByText('Couldn’t read more of the family.')).toBeNull();
  });

  it('answers a lead outside this Project with the one marker and no link everywhere, and says when a session has no family', async () => {
    server(routes({
      '/api/projects/x/sessions/s1': () => detail({ title: 'Flaky test port collision fixed', startedBy: { outside: true } }),
      '/api/projects/x/sessions/s1/family': () => Response.json(OUTSIDE_FAMILY),
    }));
    mount('/p/x/sessions/s1?tab=family');
    expect(await screen.findByText((_, node) => node?.tagName === 'P' && node.textContent === 'Started by a session not in this Project')).toBeTruthy();
    const family = await screen.findByRole('list', { name: 'Family' });
    expect(within(family).queryAllByRole('link')).toHaveLength(0);
    expect(family.textContent).toContain('A session not in this Project');
    expect(family.textContent).toContain('Started by a session not in this Project');
    cleanup();
    mount('/p/x/sessions/s1?about=1');
    const facts = await screen.findByRole('dialog', { name: 'About this session' });
    expect(await within(facts).findByText('a session not in this Project')).toBeTruthy();
    cleanup();
    server(routes({ '/api/projects/x/sessions/s1/family': () => Response.json({ ...OUTSIDE_FAMILY, startedBy: null, chainEnd: 'root', chainEndRelation: null }) }));
    mount('/p/x/sessions/s1?tab=family');
    expect(await screen.findByText('No session started this one, and none followed it.')).toBeTruthy();
  });

  it('surfaces a family read failure on Agent activity and retries into its empty state', async () => {
    let fail = true;
    server(routes({ '/api/projects/x/sessions/s1/family': () => fail ? new Response(null, { status: 503 }) : Response.json({ ...OUTSIDE_FAMILY, startedBy: null, chainEnd: 'root', chainEndRelation: null }) }));
    mount('/p/x/sessions/s1?tab=activity');
    const alert = await screen.findByRole('alert');
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('This session started no session and ran no sub-agent Myco recorded. Open a turn in Conversation to see its tool calls.')).toBeTruthy();
  });

  it('says what came of the session: how many spores, one link from their tab, and each run with whether the Deployment holds a record of its reading', async () => {
    server(routes());
    mount('/p/x/sessions/s1?about=1');
    const outcome = await screen.findByText('What came of it').then((h) => h.closest('[data-outcome]') as HTMLElement);
    // The spores themselves are listed on the Spores tab, not here.
    expect(within(outcome).queryByRole('list', { name: 'Spores from this session' })).toBeNull();
    expect(within(outcome).getByRole('link', { name: '12 spores from this session →' }).getAttribute('href')).toBe('/p/x/sessions/s1?tab=spores');

    const runs = within(within(outcome).getByRole('list', { name: 'Myco’s work on this session' })).getAllByRole('listitem');
    expect(runs.map((li) => li.getAttribute('data-outcome-run'))).toEqual(['read', 'unrecorded', 'read', 'unrecorded']);
    expect(runs[0]!.textContent).toContain('Myco learned 2 spores from it');
    expect(runs[0]!.textContent).toContain('Read it at 15:11');
    expect(runs[1]!.textContent).toContain('Myco learned 1 spore from it');
    expect(runs[1]!.textContent).toContain('Failed');
    expect(runs[2]!.textContent).toContain('Myco titled it');
    // A title run dispatched on this session before reads were recorded: no record, never "read nothing".
    expect(runs[3]!.textContent).toContain('Myco was asked to title it');
    for (const run of [runs[1]!, runs[3]!]) expect(run.textContent).not.toMatch(/No record|read nothing/i);
    expect(outcome.textContent!.match(/No record of what/g)).toEqual(['No record of what']);
    expect(outcome.textContent).toContain('No record of what 2 of these runs read.');
    expect(within(runs[3]!).getByRole('link').getAttribute('href')).toBe('/p/x/work/runs/run_0ld7171e00');
    expect(rawIdsInPage()).toEqual([]);
    cleanup();

    const learn = OUTCOME.runs[0]!;
    const standings = [['completed', 'unchanged'], ['failed', 'failed'], ['failed', 'cancelled'], ['skipped', 'interrupted'], ['queued', null], ['running', null], ['skipped', null]] as const;
    server(routes({ '/api/projects/x/sessions/s1': () => detail({}, { outcome: { ...OUTCOME, runs: standings.map(([status, result], index) => ({ ...learn, runId: `run_${index}`, status, result, spores: 0 })) } }) }));
    mount('/p/x/sessions/s1?about=1');
    const lines = within(await screen.findByRole('list', { name: 'Myco’s work on this session' })).getAllByRole('listitem').map((li) => li.firstElementChild!.textContent);
    expect(lines).toEqual(['Myco learned nothing new from it', 'Myco couldn’t learn from itFailed', 'Myco was asked to learn from itCancelled', 'Myco was asked to learn from itInterrupted',
      'Myco was asked to learn from itWaiting to start', 'Myco was asked to learn from itRunning now', 'Myco was asked to learn from itHeld off']);
  });

  it('says nothing came of a session yet, and why, whether it is open or ended', async () => {
    server(base({ '/api/projects/x/sessions/s1': () => detail({ label: 'Try the login flow' }), '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([]) }));
    mount('/p/x/sessions/s1?about=1');
    expect((await screen.findByText(/^Nothing yet/)).textContent).toBe('Nothing yet. Myco learns from a session once it ends.');
    // Open and untitled: headed by what the person typed, marked Untitled, and the summary waits for the end.
    expect(screen.getByRole('heading', { level: 1, hidden: true }).textContent).toBe('UntitledTry the login flow');
    expect(screen.getByText('Myco writes a summary once the session ends.')).toBeTruthy();
    cleanup();
    server(base({ '/api/projects/x/sessions/s1': () => detail({ endedAt: NOW - HOUR }, { untitled: 'stopped' }), '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([]) }));
    mount('/p/x/sessions/s1?about=1');
    expect((await screen.findByText(/^Nothing yet/)).textContent).toBe('Nothing yet. Myco hasn’t learned anything from this session.');
    expect(screen.getByRole('heading', { level: 1, hidden: true }).textContent).toBe('Untitled session');
    expect(screen.getByText(/^Untitled: Myco stopped trying/)).toBeTruthy();
    cleanup();
    server(base({ '/api/projects/x/sessions/s1': () => detail({ endedAt: NOW - HOUR }, { untitled: 'capture_stopped' }) }));
    mount('/p/x/sessions/s1?about=1');
    expect(await screen.findByText(/^Untitled: Myco stopped reading this session’s transcript/)).toBeTruthy();
    expect(screen.queryByText(/transcript is still being processed/)).toBeNull();
    cleanup();
    server(base({ '/api/projects/x/sessions/s1': () => detail({ endedAt: NOW - HOUR }, { untitled: 'capture_unsupported' }) }));
    mount('/p/x/sessions/s1?about=1');
    expect(await screen.findByText(/^Untitled: Myco does not read this agent’s transcripts/)).toBeTruthy();
    cleanup();
    const hold = 'Waiting until the daily budget has room for this run.';
    for (const [untitled, said] of [['queued', `Untitled: its title is in the queue. ${hold}`], ['waiting', `Untitled for now. ${hold}`]]) {
      server(routes({ '/api/projects/x/sessions/s1': () => detail({ endedAt: NOW - HOUR }, { untitled, titleWait: hold, summariesWait: hold }) }));
      mount('/p/x/sessions/s1');
      expect(await screen.findByText(said!)).toBeTruthy();
      expect(await screen.findByText(`Not summarized yet. ${hold}`)).toBeTruthy();
      cleanup();
    }
  });

  it('keeps an admin’s delete, end and new title in the ⋯ menu, each behind a confirmation, and shows a member only a delete of what is theirs', async () => {
    let finishTitle!: () => void;
    const titleReady = new Promise<void>(resolve => { finishTitle = resolve; });
    let titled = false;
    let ended = false;
    let deleteAttempts = 0;
    const { requested } = server(routes({
      '/api/projects/x/sessions/s1': () => detail(ended ? { endedAt: NOW, endedBy: 'mem_q3Vb8xRk2LmT7wYz', endedByLabel: 'Ada' } : titled ? { title: 'Renamed the card', summary: 'Renamed it.' } : { label: 'Rename the card' }),
      '/api/projects/x/sessions/s1/title': async () => { await titleReady; titled = true; return Response.json({ outcome: 'completed', title: 'Renamed the card', summary: 'Renamed it.' }); },
      '/api/projects/x/runs/run_t1aaaaaa': () => Response.json({ run: { id: 'run_t1aaaaaa', status: 'running' }, phases: [], reports: [], projectId: 'x' }),
      '/api/projects/x/sessions/s1/end': () => { ended = true; return Response.json({ outcome: 'ended', endedAt: NOW }); },
      '/api/projects/x/sessions/s1/tombstone': () => {
        deleteAttempts += 1;
        return deleteAttempts === 1 ? new Response(null, { status: 503 }) : Response.json({ applied: true, removed: 8, blobsFreed: 2, blobsLeft: 0 });
      },
      '/api/sessions': () => page([]),
    }));
    const client = mount('/p/x/sessions/s1');
    const openMenu = async () => {
      fireEvent.keyDown(await screen.findByRole('button', { name: 'Session actions' }), { key: 'Enter' });
      return screen.findByRole('menu');
    };

    // The ask can be cancelled; a completed ask displays the saved title and summary.
    fireEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Write a new title and summary' }));
    let dialog = await screen.findByRole('dialog', { name: 'Write a new title and summary?' });
    expect(dialog.textContent).toContain('Rename the card');
    expect(dialog.textContent).toContain('spends tokens');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(requested.some((p) => p.endsWith('/title'))).toBe(false);
    fireEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Write a new title and summary' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Write a new title and summary?' })).getByRole('button', { name: 'Write a new title and summary' }));
    expect(screen.getByRole('dialog', { name: 'Write a new title and summary?' })).toBeTruthy();
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true));
    finishTitle();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await screen.findByText('The new title and summary are in')).getAttribute('role')).toBe('status');
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Renamed the card'));

    // End: offered while open, named, confirmed; once ended the menu no longer offers it, and every list that shows the session is read again.
    const lists = [['sessions', 'all', listPath({ projectId: null })], ['sessions', 'live', 'all', 'x'], ['today', 'sessions', 'all', TODAY]] as const;
    for (const key of lists) client.setQueryData(key, { rows: [], cursor: null });
    expect(lists.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([false, false, false]);
    fireEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'End session' }));
    dialog = await screen.findByRole('dialog', { name: 'End this session?' });
    expect(dialog.textContent).toContain('Capture isn’t stopped');
    fireEvent.click(within(dialog).getByRole('button', { name: 'End session' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(lists.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([true, true, true]));
    for (const queryKey of lists) client.removeQueries({ queryKey });
    fireEvent.click(screen.getByRole('button', { name: 'About this session' }));
    await waitFor(async () => expect((await screen.findByRole('dialog', { name: 'About this session' })).textContent).toContain('by Ada'));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'About this session' })).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(await openMenu()).queryByRole('menuitem', { name: 'End session' })).toBeNull();

    // Delete: names what goes and what stays, keeps the dialog open on a failure, and leaves for the list once done.
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Delete session' }));
    dialog = await screen.findByRole('dialog', { name: 'Delete this session?' });
    await within(dialog).findByRole('button', { name: 'Delete permanently' });
    expect(dialog.textContent).toContain('Permanently removes');
    expect(dialog.textContent).not.toContain('30 days');
    expect(dialog.querySelector('[data-delete-goes]')!.textContent).toBe('Deleted: its conversation, 1 sub-agent, and 2 attachments.');
    expect(dialog.querySelector('[data-delete-stays]')!.textContent).toBe('Kept for everyone: 3 spores learned from it. See them. Other sessions, including any it started, stay.');
    expect(within(dialog).getByRole('link', { name: 'See them' }).getAttribute('href')).toBe('/p/x/sessions/s1?tab=spores');
    expect(dialog.textContent).toContain('This can’t be undone');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Try again');
    expect(location()).toBe('/p/x/sessions/s1');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));
    await waitFor(() => expect(location()).toBe('/sessions'));
    expect(deleteAttempts).toBe(2);
    expect(rawIdsInPage()).toEqual([]);
    cleanup();

    server(routes({ '/api/projects/x/sessions/s1/tombstone': () => Response.json({ error: 'not_admin' }, { status: 403 }) }, MEMBER));
    mount('/p/x/sessions/s1');
    const menu = await openMenu();
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Delete session']);
    fireEvent.click(within(menu).getByRole('menuitem'));
    dialog = await screen.findByRole('dialog', { name: 'Delete this session?' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Delete permanently' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Nothing was deleted: somebody else may now have a part in this session. Ask an admin to delete it.');
    for (const [deletion, said] of [[{ by: 'administrator' }, 'Only an admin can delete this session, because somebody else may have a part in it.'], [null, undefined]] as const) {
      cleanup();
      server(routes({ '/api/projects/x/sessions/s1': () => detail({}, { deletion }) }, MEMBER));
      mount('/p/x/sessions/s1');
      await screen.findByRole('heading', { level: 1 });
      expect(screen.queryByRole('button', { name: 'Session actions' })).toBeNull();
      expect(document.querySelector('[data-delete-note]')?.textContent).toBe(said);
    }
  });

  it('explains the hosted storage hold before deleting a session', async () => {
    server(routes({ '/api/status': () => Response.json({ target: 'cloudflare' }) }));
    mount('/p/x/sessions/s1');
    fireEvent.keyDown(await screen.findByRole('button', { name: 'Session actions' }), { key: 'Enter' });
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Delete session' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete this session?' });
    await waitFor(() => expect(dialog.textContent).toContain('from Myco now'));
    expect(dialog.textContent).toContain('The stored data is kept for at least 30 days before removal.');
    expect(dialog.textContent).not.toContain('permanently');
    expect(within(dialog).getByRole('button', { name: 'Delete session' }).hasAttribute('disabled')).toBe(false);
  });

  it('shows a failed model call and how to ask again, keeping the dialog open', async () => {
    server(routes({ '/api/projects/x/sessions/s1/title': () => Response.json({ outcome: 'error' }) }));
    mount('/p/x/sessions/s1');
    fireEvent.keyDown(await screen.findByRole('button', { name: 'Session actions' }), { key: 'Enter' });
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Write a new title and summary' }));
    const dialog = await screen.findByRole('dialog', { name: 'Write a new title and summary?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Write a new title and summary' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('The title and summary couldn’t be written. Wait a minute and ask again.');
  });

  it('opens the newest typed turn with its prompt, image and reply, and reads a stored prompt only when asked for', async () => {
    const { requested } = server(routes());
    mount('/p/x/sessions/s1');
    const first = await screen.findByTestId(`turn-${P1}`);
    // The whole prompt, its image and its reply sit in the reader.
    await within(first).findByTestId('turn-response');
    expect(within(first).getByTestId('turn-response').textContent).toContain('done');
    expect(first.textContent).toContain('And the rest of a long prompt.');
    expect(within(first).getByRole('img', { name: 'a screenshot' }).getAttribute('src')).toBe('/api/projects/x/processed/attachment/a1');
    expect(within(first).getByRole('link', { name: 'Download a turn diagram' }).getAttribute('href')).toBe('/api/projects/x/processed/attachment/turn-file');
    fireEvent.click(within(first).getByRole('button', { name: 'Open a screenshot' }));
    const lightbox = await screen.findByRole('dialog', { name: 'Image' });
    expect(within(lightbox).getByRole('img', { name: 'a screenshot' }).getAttribute('src')).toBe('/api/projects/x/processed/attachment/a1');
    fireEvent.click(within(lightbox).getByRole('button', { name: 'Close' }));
    // The row of a long prompt carries its opening; another row opens that turn alone.
    expect(screen.getByTestId(`row-${P1}`).textContent).toContain(`Please rename the project card ${'x'.repeat(PROMPT_PREVIEW_CHARS - 'Please rename the project card '.length)}…`);
    fireEvent.click(screen.getByTestId(`row-${P3}`));
    const last = await screen.findByTestId(`turn-${P3}`);
    fireEvent.click(await within(last).findByRole('button', { name: 'Show the whole prompt' }));
    expect(await within(last).findByText('{"a":1}')).toBeTruthy();
    expect(requested).toContain(`/api/projects/x/processed/prompt/${P3}`);
    expect(requested).not.toContain(BLOB(KEY_TEXT));
    expect(within(last).getByTestId(`turn-${P4}`).textContent).toContain('steer it left');
    expect(within(last).getByTestId(`turn-${P4}`).textContent).toContain('reviewer');
    expect(requested.filter((p) => /\/turns\/[^?]+$/.test(p))).toEqual([`/api/projects/x/sessions/s1/turns/${P1}`, `/api/projects/x/sessions/s1/turns/${P3}`]);
  });

  it('reads spilled replies and steering prompts by typed identities, and links bundled and legacy tool bodies', async () => {
    const { requested } = server(routes({
      [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({
        prompt: { promptId: P1, text: 'Please rename the project card', blobKey: null, origin: 'user', createdAt: NOW },
        skippedRecords: [{ kind: 'unknown', text: 'annotation', owner: P1, page: 0, position: 1 }],
        responses: [{ responseId: 'reply-spill', text: null, blobKey: KEY_TEXT, createdAt: NOW }],
        attachments: [], plans: [], injection: null,
        children: [{ prompt: { promptId: P2, text: null, blobKey: KEY_TEXT, origin: 'user', createdAt: NOW }, responses: [], toolCallCount: 0 }],
      }),
      '/api/projects/x/processed/response/reply-spill': () => new Response('A complete processed reply'),
      [`/api/projects/x/processed/prompt/${P2}`]: () => new Response('A complete steering prompt'),
      [`/api/projects/x/sessions/s1/turns/${P1}/tool-calls?limit=200`]: () => page([
        { toolCallId: 't-spill', promptId: P1, toolName: 'Read', mycoTool: null, mycoOp: null, inputPreview: 'é'.repeat(1023), inputBytes: 2054, inputTruncated: true, inputBlobKey: null, outputPreview: 'preview', outputBlobKey: KEY_TEXT, success: true, outcome: 'succeeded', errorMessage: null, durationMs: 1, filesAffected: null, createdAt: NOW, orderedAt: NOW },
        { toolCallId: 't-legacy', promptId: P1, toolName: 'Read', mycoTool: null, mycoOp: null, inputPreview: 'legacy', inputBytes: 2054, inputTruncated: true, inputBlobKey: KEY_TEXT, outputPreview: null, outputBlobKey: null, success: true, outcome: 'succeeded', errorMessage: null, durationMs: 1, filesAffected: null, createdAt: NOW+1, orderedAt: NOW+1 },
      ]),
    }, MEMBER));
    mount('/p/x/sessions/s1');
    expect(await screen.findByText('A complete processed reply')).toBeTruthy();
    expect(screen.getByText('Myco skipped a record because this version doesn’t recognize its kind.')).toBeTruthy();
    fireEvent.click(await within(screen.getByTestId(`turn-${P2}`)).findByRole('button', { name: 'Show the whole prompt' }));
    expect(await screen.findByText('A complete steering prompt')).toBeTruthy();
    const first = screen.getByTestId(`turn-${P1}`);
    fireEvent.click(within(first).getByTestId('tool-calls-toggle'));
    const row = await screen.findByTestId('tool-call-t-spill');
    fireEvent.click(within(row).getByRole('button'));
    expect(within(row).getByText(`${'é'.repeat(1023)}…`)).toBeTruthy();
    expect(within(row).getByRole('link', { name: 'Full input' }).getAttribute('href')).toBe('/api/projects/x/processed/tool-input/t-spill');
    expect(within(row).getByRole('link', { name: 'Full output' }).getAttribute('href')).toBe('/api/projects/x/processed/tool-output/t-spill');
    const legacy = await screen.findByTestId('tool-call-t-legacy');
    fireEvent.click(within(legacy).getByRole('button'));
    expect(within(legacy).getByRole('link', { name: 'Full input' }).getAttribute('href')).toBe('/api/projects/x/processed/tool-input/t-legacy');
    expect(requested).not.toContain(BLOB(KEY_TEXT));
  });

  it('gate 1643.1: continues every turn collection and steering replies, retaining content when a page fails', async () => {
    const prompt = (id: string, text: string) => ({ promptId: id, origin: 'user', promptKind: null, parentPromptId: null, threadLabel: null, text, blobKey: null, createdAt: NOW });
    const replies = (offset: number, length: number, parent = P1) => Array.from({ length }, (_, i) => ({ responseId: `${parent}-reply-${offset + i}`, promptId: parent, text: `Reply ${parent} ${offset + i}`, blobKey: null, createdAt: NOW, orderedAt: NOW }));
    const attachments = (offset: number, length: number) => Array.from({ length }, (_, i) => ({ attachmentId: `file-${offset + i}`, promptId: P1, blobKey: KEY_TEXT, mediaType: 'application/pdf', byteSize: 1, description: `File ${offset + i}`, createdAt: NOW, orderedAt: NOW }));
    const plans = (offset: number, length: number) => Array.from({ length }, (_, i) => ({ planKey: `plan-${offset + i}`, promptId: P1, title: `Plan ${offset + i}`, status: 'draft', content: null, blobKey: null, originPath: null, progress: '', updatedBy: null, createdAt: NOW, updatedAt: NOW, orderedAt: NOW }));
    const children = (offset: number, length: number) => Array.from({ length }, (_, i) => ({ prompt: prompt(`child-${offset + i}`, `Steering ${offset + i}`), toolCallCount: 0, responses: offset + i === 0 ? replies(0, 50, 'child-0') : [], responsesCursor: offset + i === 0 ? 'child-next' : null }));
    let failReplies = true;
    const turnPath = `/api/projects/x/sessions/s1/turns/${P1}`;
    const { requested } = server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ responseCount: 51, childCount: 51, attachmentCount: 51, planCount: 51, toolCallCount: 0 })]),
      [turnPath]: () => Response.json({ prompt: prompt(P1, 'Turn with many parts'), responses: replies(0, 50), attachments: attachments(0, 50), plans: plans(0, 50), children: children(0, 50), injection: null, cursors: { responses: 'next', attachments: 'next', plans: 'next', children: 'next' } }),
      [`${turnPath}?collection=responses&cursor=next`]: () => failReplies ? new Response(null, { status: 503 }) : page(replies(50, 1)),
      [`${turnPath}?collection=attachments&cursor=next`]: () => page(attachments(50, 1)),
      [`${turnPath}?collection=plans&cursor=next`]: () => page(plans(50, 1)),
      [`${turnPath}?collection=children&cursor=next`]: () => page(children(50, 1)),
      '/api/projects/x/sessions/s1/turns/child-0?collection=responses&cursor=child-next': () => page(replies(50, 1, 'child-0')),
    }));
    mount('/p/x/sessions/s1', new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const body = await screen.findByText('Turn with many parts');
    const card = body.closest('article')!;
    for (const label of ['attachments', 'plans', 'steering prompts']) fireEvent.click(within(card).getByRole('button', { name: `Show more ${label}` }));
    expect(await screen.findByText('Download File 50')).toBeTruthy();
    expect(await screen.findByText('Plan 50')).toBeTruthy();
    expect(await screen.findByText('Steering 50')).toBeTruthy();
    const firstChild = screen.getAllByTestId(/^turn-child-/)[0]!;
    fireEvent.click(await within(firstChild).findByRole('button', { name: 'Show more replies' }));
    expect(await screen.findByText('Reply child-0 50')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'Show more replies' }));
    expect(await within(card).findByRole('alert')).toBeTruthy();
    expect(within(card).getByText(`Reply ${P1} 49`)).toBeTruthy();
    failReplies = false;
    fireEvent.click(within(card).getByRole('button', { name: 'Retry reading replies' }));
    expect(await screen.findByText(`Reply ${P1} 50`)).toBeTruthy();
    expect(requested.filter((path) => path.includes('collection=children'))).toHaveLength(1);
  });

  it('gate 1643.1: reopening a paged turn refreshes retained replies and discovers late continuations', async () => {
    let total = 51;
    let failRefresh = false;
    const replies = (start: number, end: number) => Array.from({ length: end - start }, (_, i) => ({ responseId: `reply-${start + i}`, promptId: P1, text: `Retained reply ${start + i}`, blobKey: null, createdAt: NOW, orderedAt: NOW }));
    const turnPath = `/api/projects/x/sessions/s1/turns/${P1}`;
    const { requested } = server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ responseCount: total, toolCallCount: 0 })]),
      [turnPath]: () => Response.json({
        prompt: { promptId: P1, origin: 'user', promptKind: null, parentPromptId: null, threadLabel: null, text: 'Turn receiving late replies', blobKey: null, createdAt: NOW },
        responses: replies(1, 51), attachments: [], plans: [], children: [], injection: null,
        cursors: { responses: 'next', attachments: null, plans: null, children: null },
      }),
      [`${turnPath}?collection=responses`]: () => failRefresh ? new Response(null, { status: 503 }) : page(replies(1, 51), 'next'),
      [`${turnPath}?collection=responses&cursor=next`]: () => page(replies(51, Math.min(total + 1, 101)), total > 100 ? 'last' : null),
      [`${turnPath}?collection=responses&cursor=last`]: () => page(replies(101, total + 1)),
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount('/p/x/sessions/s1', client);
    await screen.findByText('Turn receiving late replies');
    expect(requested.filter((path) => path.includes('collection='))).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Show more replies' }));
    expect(await screen.findByText('Retained reply 51')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show more replies' })).toBeNull();
    cleanup();

    total = 52;
    mount('/p/x/sessions/s1', client);
    expect(await screen.findByText('Retained reply 52')).toBeTruthy();
    expect(requested.filter((path) => path.includes('collection=') && !path.includes('collection=responses'))).toHaveLength(0);
    cleanup();

    total = 101;
    mount('/p/x/sessions/s1', client);
    expect(await screen.findByText('Retained reply 100')).toBeTruthy();
    expect(screen.queryByText('Retained reply 101')).toBeNull();
    expect(requested.filter((path) => path.endsWith('cursor=last'))).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Show more replies' }));
    expect(await screen.findByText('Retained reply 101')).toBeTruthy();
    cleanup();

    failRefresh = true;
    mount('/p/x/sessions/s1', client);
    expect(await screen.findByText(/More replies could not be read/)).toBeTruthy();
    expect(screen.getByText('Retained reply 101')).toBeTruthy();
    failRefresh = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry reading replies' }));
    await waitFor(() => expect(screen.queryByText(/More replies could not be read/)).toBeNull());
    expect(screen.getByText('Retained reply 101')).toBeTruthy();
  });

  for (const refresh of ['cached', 'failed', 'fresh'] as const) {
    it(`gate 1643.1: inserted first-page replies appear once with ${refresh} parent detail and retained continuations`, async () => {
      let changed = false;
      const reply = (id: number) => ({ responseId: `insert-reply-${id}`, promptId: P1, text: `Inserted-page reply ${id}`, blobKey: null, createdAt: NOW, orderedAt: NOW });
      const original = Array.from({ length: 61 }, (_, i) => reply(i + 1));
      const inserted = reply(25.5);
      const current = () => changed ? [...original.slice(0, 25), inserted, ...original.slice(25)] : original;
      const turnPath = `/api/projects/x/sessions/s1/turns/${P1}`;
      const body = () => Response.json({
        prompt: { promptId: P1, origin: 'user', text: 'A turn with shifting pages', blobKey: null, createdAt: NOW },
        responses: current().slice(0, 50), attachments: [], plans: [], children: [], injection: null,
        cursors: { responses: changed ? 'new' : 'old', attachments: null, plans: null, children: null },
      });
      const { requested } = server(routes({
        '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ responseCount: 62, toolCallCount: 0 })]),
        [turnPath]: () => changed && refresh === 'failed' ? new Response(null, { status: 503 }) : body(),
        [`${turnPath}?collection=responses`]: () => page(current().slice(0, 50), changed ? 'new' : 'old'),
        [`${turnPath}?collection=responses&cursor=old`]: () => page(original.slice(50)),
        [`${turnPath}?collection=responses&cursor=new`]: () => page([current()[49]!, ...current().slice(50)]),
      }));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
      mount('/p/x/sessions/s1', client);
      await screen.findByText('A turn with shifting pages');
      expect(requested.some((path) => path.includes('collection='))).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Show more replies' }));
      expect(await screen.findByText('Inserted-page reply 61')).toBeTruthy();
      changed = true;
      if (refresh === 'fresh') {
        await act(async () => { await client.invalidateQueries({ queryKey: ['turn', 'x', 's1', P1], exact: true }); });
      } else {
        cleanup();
        if (refresh === 'failed') client.setQueryDefaults(['turn', 'x', 's1', P1], { staleTime: 0 });
        mount('/p/x/sessions/s1', client);
      }
      fireEvent.click(await screen.findByRole('button', { name: '61 earlier replies' }));
      expect(await screen.findByText('Inserted-page reply 25.5')).toBeTruthy();
      await waitFor(() => expect(screen.getAllByTestId('turn-response')).toHaveLength(62));
      for (const row of [...original, inserted]) expect(screen.getAllByText(row.text)).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'Show more replies' })).toBeNull();
      if (refresh === 'failed') expect(await screen.findByText(/Showing the last successful this turn read/)).toBeTruthy();
      if (refresh === 'cached') expect(requested.filter((path) => path === turnPath)).toHaveLength(1);
    });
  }

  it('gate 1643.1: overlapping plan identities retain the latest status and every final plan', async () => {
    const plan = (id: number, status = 'draft') => ({ planKey: `merge-plan-${id}`, promptId: P1, title: `Merge plan ${id}`, status, content: null, blobKey: null, originPath: null, progress: '', updatedBy: null, createdAt: NOW, updatedAt: NOW, orderedAt: NOW });
    const turnPath = `/api/projects/x/sessions/s1/turns/${P1}`;
    server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ planCount: 51, toolCallCount: 0 })]),
      [turnPath]: () => Response.json({ prompt: { promptId: P1, text: 'Plans sharing page boundaries', blobKey: null, origin: 'user', createdAt: NOW }, responses: [], attachments: [], children: [], injection: null, plans: Array.from({ length: 50 }, (_, i) => plan(i + 1)), cursors: { plans: 'next' } }),
      [`${turnPath}?collection=plans&cursor=next`]: () => page([plan(1, 'completed'), plan(51)]),
    }));
    mount('/p/x/sessions/s1');
    await screen.findByText('Plans sharing page boundaries');
    fireEvent.click(screen.getByRole('button', { name: 'Show more plans' }));
    expect(await screen.findByText('Merge plan 51')).toBeTruthy();
    expect(screen.getAllByText('Merge plan 1')).toHaveLength(1);
    expect(screen.getByText('Merge plan 1').closest('[data-plan-line]')?.getAttribute('data-plan-line')).toBe('completed');
    expect(screen.getByTestId('turn-plans').children).toHaveLength(51);
  });

  it('reads on through a wide turn\'s pages for one ask, at most four of them, and says when the bound stopped it', async () => {
    const turnPath = `/api/projects/x/sessions/s1/turns/${P1}`;
    const plan = { planKey: 'mid', promptId: P1, title: 'Mid-turn plan', status: 'active', content: null, blobKey: null, originPath: null, progress: '', updatedBy: null, createdAt: NOW, updatedAt: NOW, orderedAt: NOW };
    const wide = (planAt: number) => {
      const reads: Record<string, () => Response> = {};
      for (let at = 1; at <= 8; at += 1) reads[`${turnPath}?collection=plans&cursor=p${at}`] = () => page(at === planAt ? [plan] : [], `p${at + 1}`);
      return routes({
        '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ planCount: 1, toolCallCount: 240 })]),
        [turnPath]: () => Response.json({ prompt: { promptId: P1, text: 'A wide turn', blobKey: null, origin: 'user', createdAt: NOW }, responses: [], attachments: [], children: [], plans: [], injection: null, toolCounts: { total: 240, shown: 18 }, cursors: { plans: 'p1' } }),
        ...reads,
      });
    };
    const planReads = (requested: string[]) => requested.filter((path) => path.includes('collection=plans')).length;
    const near = server(wide(3));
    mount('/p/x/sessions/s1');
    fireEvent.click(await screen.findByRole('button', { name: 'Show more plans' }));
    expect(await screen.findByText('Mid-turn plan')).toBeTruthy();
    expect(planReads(near.requested)).toBe(3);
    expect(screen.queryByRole('button', { name: 'Show more plans' })).toBeNull();
    cleanup();

    const far = server(wide(6));
    mount('/p/x/sessions/s1');
    fireEvent.click(await screen.findByRole('button', { name: 'Show more plans' }));
    expect(await screen.findByText('Still reading this turn…')).toBeTruthy();
    expect(planReads(far.requested)).toBe(4);
    expect(screen.queryByText('Mid-turn plan')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show more plans' }));
    expect(await screen.findByText('Mid-turn plan')).toBeTruthy();
    expect(planReads(far.requested)).toBe(6);
    expect(screen.queryByText('Still reading this turn…')).toBeNull();
  });

  it('hides a plan envelope only once the page shows that plan, and shows the reply as written until then', async () => {
    const turnPath = `/api/projects/x/sessions/s1/turns/${P1}`;
    const reply = (id: string, text: string) => ({ responseId: id, promptId: P1, text, blobKey: null, createdAt: NOW, orderedAt: NOW });
    const plan = (key: string, content: string) => ({ planKey: key, promptId: P1, title: key, status: 'active', content, blobKey: null, originPath: null, progress: '', updatedBy: null, createdAt: NOW, updatedAt: NOW, orderedAt: NOW });
    server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ planCount: 2, responseCount: 2, toolCallCount: 0 })]),
      [turnPath]: () => Response.json({ prompt: { promptId: P1, text: 'Plan it', blobKey: null, origin: 'user', createdAt: NOW }, attachments: [], children: [], injection: null,
        responses: [reply('only', '<ultraplan>\n# Shown plan\n</ultraplan>'), reply('said', 'Looking now.\n\n<ultraplan>\n# Shown plan\n</ultraplan>\n\n<ultraplan>\n# Later plan\n</ultraplan>\n\nDone <ultraplan>unclosed')],
        plans: [plan('Shown', '# Shown plan')], cursors: { plans: 'next' } }),
      [`${turnPath}?collection=plans&cursor=next`]: () => page([plan('Later', '# Later plan')]),
    }));
    mount('/p/x/sessions/s1');
    const said = await screen.findByTestId('turn-response');
    expect(said.textContent).toContain('Looking now.');
    expect(said.textContent).toContain('Done <ultraplan>unclosed');
    expect(said.textContent).not.toContain('# Shown plan');
    expect(said.textContent).toContain('# Later plan');
    fireEvent.click(screen.getByRole('button', { name: 'Show more plans' }));
    expect(await within(await screen.findByTestId('turn-plans')).findByText('Later')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('turn-response').textContent).not.toContain('# Later plan'));
    fireEvent.click(screen.getByRole('button', { name: '1 earlier reply' }));
    expect(await screen.findByText('This reply is a plan.')).toBeTruthy();
  });

  it('keeps a plan tag written as an example in code, with or without a plan of that body', () => {
    const plans = ['steps', 'sample'];
    for (const text of ['Use `<proposed_plan>steps</proposed_plan>` in the example.', '```xml\n<proposed_plan>sample</proposed_plan>\n```', '~~~\n<proposed_plan>sample</proposed_plan>\n', 'Example:\n\n    <proposed_plan>sample</proposed_plan>\n\nEnd.', 'The literal string "<proposed_plan>sample</proposed_plan>" is the example.', '<proposed_plan>sample</proposed_plan> is the example.'])
      expect(replyDisplay(text, 'codex', plans)).toBe(text);
    expect(replyDisplay('Before\n\n<proposed_plan>\n```sh\nrun\n```\n</proposed_plan>', 'codex', ['```sh\nrun\n```'])).toBe('Before');
    expect(replyDisplay('Before\n<proposed_plan>sample</proposed_plan>  \nAfter', 'codex', plans)).toBe('Before\n  \nAfter');
    expect(replyDisplay('<proposed_plan>sample</proposed_plan>', 'cursor', plans)).toBe('<proposed_plan>sample</proposed_plan>');
  });

  it('shows an envelope split across assistant messages as written, since the parser made no plan of it', async () => {
    const lines = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Show an envelope' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '<proposed_plan>\n# Sample' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Body\n</proposed_plan>' }] },
    ].map((payload, i) => ({ offset: i * 100, value: { type: 'response_item', timestamp: '2026-01-01T00:00:00Z', payload } }));
    const events = await PARSERS.codex!.parse({ transcriptId: 'tx_split', recordScheme: 'legacy-session-v1', scheme: 'offset-v1', sessionId: 's1', now: NOW, lines } as never);
    expect(events.filter((event) => event.kind === 'plan')).toHaveLength(0);
    const replied = events.find((event) => event.kind === 'response')!.payload.text as string;
    expect(replyDisplay(replied, 'codex', [])).toBe(replied);
  });

  it('keeps an ask and its stop to the turn they were made on when the reader is reused', async () => {
    const reads: string[] = [];
    let release = () => {};
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      reads.push(path);
      if (path.includes('/turns/held?')) await new Promise<void>((resolve) => { release = resolve; });
      return Response.json({ rows: [], cursor: 'next' });
    }) as typeof fetch;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const none: Array<{ id: string }> = [];
    const rowKey = (row: { id: string }) => row.id;
    const { result, rerender } = renderHook(({ id }) => useTurnCollection('x', 's1', id, 'plans', none, 'next', rowKey), { initialProps: { id: 'held' }, wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    const readsOf = (id: string) => reads.filter((path) => path.includes(`/turns/${id}?`)).length;
    act(() => result.current.more());
    await waitFor(() => expect(readsOf('held')).toBe(1));
    rerender({ id: 'next' });
    await act(async () => { release(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(readsOf('next')).toBe(0);
    act(() => result.current.more());
    await waitFor(() => expect(result.current.stalled).toBe(true));
    expect(readsOf('next')).toBe(4);
    rerender({ id: 'other' });
    expect(result.current.stalled).toBe(false);
    expect(readsOf('other')).toBe(0);
    client.clear();
  });

  it('offers a wide turn\'s unread pages only for what the turn holds', async () => {
    const turnPath = `/api/projects/x/sessions/s1/turns/${P1}`;
    server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ responseCount: 1, toolCallCount: 320 })]),
      [turnPath]: () => Response.json({ prompt: { promptId: P1, text: 'A wide turn', blobKey: null, origin: 'user', createdAt: NOW }, responses: [{ responseId: 'closing', promptId: P1, text: 'The closing reply', blobKey: null, createdAt: NOW, orderedAt: NOW }], attachments: [], children: [], plans: [], injection: null, toolCounts: { total: 320, shown: 28 }, cursors: { responses: 'next', plans: 'next', children: 'next', attachments: null, answers: null } }),
    }));
    mount('/p/x/sessions/s1');
    expect(await screen.findByText('The closing reply')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Show more/ })).toBeNull();
  });

  it('gate 1643.3: an initial turn-body failure offers a manual retry that reads the body', async () => {
    let failed = true;
    const turnPath = `/api/projects/x/sessions/s1/turns/${P1}`;
    const { requested } = server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ toolCallCount: 0 })]),
      [turnPath]: () => failed ? new Response(null, { status: 503 }) : Response.json({ prompt: { promptId: P1, text: 'Recovered turn', blobKey: null, origin: 'user', createdAt: NOW }, responses: [{ responseId: 'recovered', text: 'Recovered reply', blobKey: null, createdAt: NOW }], attachments: [], plans: [], children: [], injection: null }),
    }));
    mount('/p/x/sessions/s1');
    const card = await screen.findByTestId(`turn-${P1}`);
    expect(await within(card).findByText(/Couldn’t read this turn/)).toBeTruthy();
    failed = false;
    fireEvent.click(within(card).getByRole('button', { name: 'Retry' }));
    expect(await within(card).findByText('Recovered reply')).toBeTruthy();
    expect(within(card).queryByRole('alert')).toBeNull();
    expect(requested.filter((path) => path === turnPath)).toHaveLength(2);
  });

  it('reads a turn’s tool calls only when they open, then shows how each went', async () => {
    // The turn's first pages hold none of its calls, so its summary is partial: the turn's own count still offers them.
    const { requested } = server(routes({ [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({
      prompt: { promptId: P1, origin: 'user', promptKind: null, parentPromptId: null, threadLabel: null, text: 'Please rename the project card', blobKey: null, createdAt: NOW - 3000 },
      responses: [], attachments: [], plans: [], injection: null, children: [],
      tools: { complete: false, total: 0, failed: 0, byTool: [], failures: [], files: [], myco: [] },
    }) }));
    mount('/p/x/sessions/s1');
    const first = await screen.findByTestId(`turn-${P1}`);
    const toggle = await within(first).findByTestId('tool-calls-toggle');
    expect(requested.some((p) => p.includes('/tool-calls'))).toBe(false);
    fireEvent.click(toggle);
    const row = await within(first).findByTestId('tool-call-t1');
    expect(row.textContent).toContain('Write');
    expect(row.textContent).toContain('/repo/a.ts');
    expect(row.textContent).toContain('42ms');
    expect(within(row).queryByText('disk full')).toBeNull();
    fireEvent.click(within(row).getByRole('button', { expanded: false }));
    expect(within(row).getByText('disk full')).toBeTruthy();
    expect(within(row).getByText(/Input · 186 KB/)).toBeTruthy();
  });

  it('shows what Myco added to a prompt as one folded line, opening on the spores it served', async () => {
    server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ promptId: P1, preview: 'Please rename the project card' })]),
      [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({
        prompt: { promptId: P1, origin: 'user', promptKind: null, parentPromptId: null, threadLabel: null, text: 'Please rename the project card', blobKey: null, createdAt: NOW - 3000 },
        responses: [], attachments: [], plans: [], children: [],
        injection: { sporeIds: ['sp1', 'sp2', 'sp_gone'], createdAt: NOW - 3100, spores: [
          { id: 'sp1', observationType: 'decision', preview: 'the selector reads recency' },
          { id: 'sp2', observationType: 'bug_fix', preview: 'the hook answers before the event lands' },
        ] },
      }),
    }));
    mount('/p/x/sessions/s1');
    const row = await within(await screen.findByTestId(`turn-${P1}`)).findByTestId('turn-injection');
    expect(row.textContent).toContain('Myco added 3 spores to this prompt');
    expect(within(row).queryByText('the selector reads recency')).toBeNull();
    fireEvent.click(within(row).getByRole('button'));
    expect(await within(row).findByText('the selector reads recency')).toBeTruthy();
    expect(within(row).getByText('Fix')).toBeTruthy();
    expect(within(row).getAllByRole('link').map((l) => l.getAttribute('href'))).toEqual(['/p/x/spores/sp1', '/p/x/spores/sp2']);
    expect(within(row).getByText('1 spore no longer kept')).toBeTruthy();
  });

  it('shows all contributions, empty-answer diagnostics, durations and a nested sub-agent without inventing tokens', async () => {
    const prompt = (id: string, origin: string, text: string, parentPromptId: string | null = null) => ({ promptId: id, origin, text, parentPromptId, promptKind: null, threadLabel: null, blobKey: null, createdAt: NOW - 3000 });
    const empty = { responses: [], attachments: [], plans: [], children: [], injection: null };
    const { requested } = server(routes({
      '/api/projects/x/sessions/s1': () => detail({ endedAt: NOW - 20 * MINUTE }, { turnContexts: { [P2]: { subagents: 1 } }, metrics: { tools: [{ toolName: 'Read', count: 3 }], tokens: null } }),
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn()]),
      [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({ ...empty,
        prompt: prompt(P1, 'user', '<command-name>/fork</command-name><command-args></command-args>'),
        metrics: { tools: [{ toolName: 'Read', count: 2 }], durationMs: 1234, tokens: null },
        tools: { complete: true, total: 3, failed: 1, byTool: [{ toolName: 'Read', count: 2 }, { toolName: 'Bash', count: 1 }], files: ['src/read.ts'], filesNamed: 3,
          myco: [{ tool: 'myco_search', op: null, count: 1, failed: 0 }],
          failures: [{ toolCallId: 'failed-call', promptId: P1, toolName: 'Bash', mycoTool: null, mycoOp: null, inputPreview: 'npm test', inputBytes: 8,
            inputTruncated: false, inputBlobKey: null, outputPreview: null, outputBlobKey: null, success: false, outcome: 'failed', errorMessage: '\u001b[31m[lint error]\u001b[0m: exit 1, rows[0m]',
            durationMs: null, filesAffected: null, createdAt: NOW, orderedAt: NOW }] },
        injection: { sporeIds: ['sp1'], spores: [{ id: 'sp1', observationType: 'decision', preview: 'Shared read path' }], planIds: ['plan1'], plans: [{ planKey: 'plan1', title: 'Session audit plan' }], createdAt: NOW },
        answers: [{ id: 'empty-answer', outcome: 'empty', contextChars: 0, parts: [], skipped: ['spores:empty'], failures: [], selection: { ...emptyInjectionCounts(), sporeRawMatches: 12 }, createdAt: NOW }, { id: 'answer', outcome: 'empty', contextChars: 0, parts: [], skipped: ['spores', 'plan-nudge:no_intent'], failures: [{ contributor: 'spores', error: 'store_quota', operation: 'hydrate_spores' }], selection: emptyInjectionCounts(), createdAt: NOW }],
        children: [
          { prompt: prompt(P2, 'agent_dispatch', 'Review the change', P1), responses: [], toolCallCount: 1, childCount: 0,
            body: { ...empty, prompt: prompt(P2, 'agent_dispatch', 'Review the change', P1), metrics: { tools: [{ toolName: 'Read', count: 1 }], durationMs: 500, tokens: null } } },
          { prompt: prompt(P3, 'user', 'Also check the steering context', P1), responses: [], toolCallCount: 1, childCount: 0,
            body: { ...empty, prompt: prompt(P3, 'user', 'Also check the steering context', P1), metrics: { tools: [{ toolName: 'Write', count: 1 }], durationMs: 750, tokens: null }, answers: [{ id: 'steering-answer', outcome: 'empty', contextChars: 0, parts: [], skipped: ['spores:short_prompt'], failures: [], selection: emptyInjectionCounts(), createdAt: NOW }] } },
        ],
      }),
      [`/api/projects/x/sessions/s1/turns/${P2}`]: () => Response.json({ ...empty, prompt: prompt(P2, 'agent_dispatch', 'Review the change', P1), context: { subagents: 1 }, metrics: { tools: [{ toolName: 'Read', count: 1 }], durationMs: 500, tokens: null } }),
      [`/api/projects/x/sessions/s1/turns/${P3}`]: () => Response.json({ ...empty, prompt: prompt(P3, 'user', 'Also check the steering context', P1), metrics: { tools: [{ toolName: 'Write', count: 1 }], durationMs: 750, tokens: null }, answers: [{ id: 'steering-answer', outcome: 'empty', contextChars: 0, parts: [], skipped: ['spores:short_prompt'], failures: [], selection: {}, createdAt: NOW }] }),
    }));
    mount('/p/x/sessions/s1');
    const parent = await screen.findByTestId(`turn-${P1}`);
    expect(within(parent).queryByText('Myco gave this session the project’s instructions when it started')).toBeNull();
    expect(await within(parent).findByText('Ran /fork')).toBeTruthy();
    expect(within(parent).queryByRole('button', { name: 'Ran /fork' })).toBeNull();
    expect(within(parent).queryByText('/fork')).toBeNull();
    expect(within(parent).queryByRole('button', { name: 'Command arguments' })).toBeNull();
    // The turn's tool calls in brief: its Myco call named, its failure open to read, the files it edited folded.
    const summary = within(parent).getAllByTestId('tool-use').at(-1)!;
    expect(within(summary).getByText('myco_search')).toBeTruthy();
    expect(within(within(summary).getByRole('list', { name: 'Failed tool calls' })).getByTestId('failed-call-failed-call').textContent).toContain('[lint error]: exit 1, rows[0m]');
    expect(within(summary).getByText('1 file edited · 3 named')).toBeTruthy();
    expect(within(parent).getByText('1.2s')).toBeTruthy();
    fireEvent.click(within(parent).getByRole('button', { name: 'Myco context lookup failed' }));
    expect(within(parent).getAllByText(/Memory lookup failed/)).toHaveLength(1);
    fireEvent.click(within(summary).getAllByRole('button', { name: 'Myco prepared no context' })[0]!);
    expect(within(parent).getByText('12 matches, none relevant enough')).toBeTruthy();
    expect(within(parent).getByText('Memory lookup failed · Storage is full')).toBeTruthy();
    fireEvent.click(within(parent).getByRole('button', { name: 'Myco added 1 spore and 1 plan to this prompt' }));
    expect(within(parent).getByRole('link', { name: 'Session audit plan' }).getAttribute('href')).toBe('/p/x/plans/plan1');
    const child = await within(parent).findByTestId(`turn-${P2}`);
    await within(child).findByText('Myco prepared 1 sub-agent preamble');
    const steering = await within(parent).findByTestId(`turn-${P3}`);
    fireEvent.click(within(steering).getByRole('button', { name: 'Myco prepared no context' }));
    expect(within(steering).getByText('Prompt too short to match')).toBeTruthy();
    expect(within(steering).queryByText('No matches found')).toBeNull();
    expect(within(steering).getByText('Steered while it ran')).toBeTruthy();
    expect(requested).not.toContain('/api/projects/x/sessions/s1/turns/' + P2);
    expect(requested).not.toContain('/api/projects/x/sessions/s1/turns/' + P3);
    fireEvent.click(screen.getByRole('button', { name: 'About this session' }));
    const about = await screen.findByRole('dialog', { name: 'About this session' });
    await within(about).findByText('Myco gave this session the project’s instructions when it started');
    expect(within(about).getByText('Read × 3')).toBeTruthy();
    fireEvent.click(within(about).getByRole('button', { name: 'Technical details' }));
    expect(within(about).getByText('This agent didn’t report how many it used')).toBeTruthy();
    expect(within(about).getByText('Wall time')).toBeTruthy();
  });

  it('clears the pending reply notice and shows delivered spores when publication advances', async () => {
    let published = false, beats = 0;
    const interval = globalThis.setInterval;
    globalThis.setInterval = ((handler: TimerHandler, ms?: number, ...args: unknown[]) =>
      interval(handler, ms === TICK_MS || ms === RUNNING_TICK_MS ? 20 : ms, ...args)) as typeof setInterval;
    try {
      server(routes({
        ...Object.fromEntries(['attachments', 'responses', 'plans', 'children', 'answers'].map(collection =>
          [`/api/projects/x/sessions/s1/turns/${P1}?collection=${collection}`, () => page([])])),
        '/api/work/now': () => Response.json({ running: [], waiting: [], needsYou: [], runningTotal: 0, runningHasMore: false, unavailable: [],
          projects: { read: 1, total: 1, hasMore: false, cursor: null }, marks: { runs: 'r', sessions: ++beats > 1 && published ? 's2' : 's1', knowledge: 'k', recovery: 'b', fleet: 'f', attention: 'a' } }),
        '/api/projects/x/sessions/s1': () => detail({ publishedRevision: published ? 2 : 1, replyUnfinished: !published }),
        '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn()]),
        [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({
          prompt: { promptId: P1, origin: 'user', text: 'Inspect the orchard', blobKey: null, createdAt: NOW },
          responses: [], attachments: [], plans: [], children: [],
          injection: published ? { sporeIds: ['orchard-memory'], planIds: [], createdAt: NOW, plans: [],
            spores: [{ id: 'orchard-memory', observationType: 'gotcha', preview: 'Retain delivery evidence.' }] } : null,
        }),
      }));
      mount('/p/x/sessions/s1');
      await screen.findByText('Inspect the orchard');
      expect(screen.getByText('The latest reply appears here once it is complete.')).toBeTruthy();
      expect(screen.queryByText(/Myco added 1 spore to this prompt/)).toBeNull();
      published = true;
      expect(await screen.findByText(/Myco added 1 spore to this prompt/)).toBeTruthy();
      expect(screen.queryByText('The latest reply appears here once it is complete.')).toBeNull();
    } finally { globalThis.setInterval = interval; }
  });

  it('explains an empty match set once', async () => {
    server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn()]),
      [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({
        prompt: { promptId: P1, origin: 'user', promptKind: null, parentPromptId: null, threadLabel: null, text: 'Review this', blobKey: null, createdAt: NOW },
        responses: [], attachments: [], plans: [], children: [], injection: null,
        answers: [{ id: 'empty', outcome: 'empty', contextChars: 0, parts: [], skipped: ['spores:empty'], failures: [], selection: emptyInjectionCounts(), createdAt: NOW }],
      }),
    }));
    mount('/p/x/sessions/s1');
    fireEvent.click(await screen.findByRole('button', { name: 'Myco prepared no context' }));
    expect(screen.getAllByText('No relevant memories found')).toHaveLength(1);
    expect(screen.queryByText('No matches found')).toBeNull();
  });

  it('normalizes long inline prompts once and normalizes fetched prompt bodies', async () => {
    const promptText = 'file preamble\n## My request for Codex:\n' + 'word '.repeat(140) + '\n## My request for Codex:\nkeep this second marker';
    const common = { origin: 'user', parentPromptId: null, threadLabel: null, promptKind: null, createdAt: NOW, responses: [], attachments: [], plans: [], injection: null, children: [] };
    server(routes({
      '/api/projects/x/sessions/s1': () => detail({ agent: 'codex' }),
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ promptId: P1 }), turn({ promptId: P2 })]),
      [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({ ...common, prompt: { ...common, promptId: P1, text: promptText, blobKey: null } }),
      [`/api/projects/x/sessions/s1/turns/${P2}`]: () => Response.json({ ...common, prompt: { ...common, promptId: P2, text: null, blobKey: KEY_TEXT } }),
      [`/api/projects/x/processed/prompt/${P2}`]: () => new Response('<subagent_notification>Stored delegation</subagent_notification>'),
    }));
    mount('/p/x/sessions/s1');
    const inline = await screen.findByTestId(`turn-${P1}`);
    await within(inline).findByRole('button', { name: 'Show the whole prompt' });
    expect(inline.textContent).toContain('file preamble');
    fireEvent.click(within(inline).getByRole('button', { name: 'Show the whole prompt' }));
    expect(inline.textContent).toContain('## My request for Codex:');
    fireEvent.click(screen.getByTestId(`row-${P2}`));
    const stored = await screen.findByTestId(`turn-${P2}`);
    fireEvent.click(await within(stored).findByRole('button', { name: 'Show the whole prompt' }));
    fireEvent.click(await within(stored).findByRole('button', { name: 'Sub-agent notification' }));
    await within(stored).findByText('Stored delegation');
    expect(stored.textContent).not.toContain('<subagent_notification>');
  });

  const spore = (over: Record<string, unknown>) => ({ id: 'sp1', agentId: 'agent_1', sessionId: 's1', promptId: null, observationType: 'gotcha', status: 'active', content: 'The cache lies after a rebase.', agentLine: null, context: null, importance: 8, filePath: null, tags: null, contentHash: null, properties: null, createdAt: NOW - MINUTE, updatedAt: null, embedded: 0, ...over });
  const SPORES = '/api/projects/x/spores?limit=25&session=s1';
  const listed = (name: string) => within(screen.getByRole('list', { name })).getAllByRole('listitem');

  /**
   * The spores route as the store pages it: newest first with the id breaking a tie, a page continuing after the
   * spore its cursor names, `cursor` null on the last page, and `total` counted as each page is read.
   */
  const sporeStore = (held: ReturnType<typeof spore>[], total: () => number = () => held.length) => {
    const order = (a: ReturnType<typeof spore>, b: ReturnType<typeof spore>) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    return (url: URL) => {
      const rows = [...held].sort(order);
      const cursor = url.searchParams.get('cursor');
      const [at, id] = cursor === null ? [Infinity, ''] : [Number(cursor.slice(0, cursor.indexOf(':'))), cursor.slice(cursor.indexOf(':') + 1)];
      const after = rows.filter((r) => r.createdAt < at || (r.createdAt === at && r.id < id));
      const page = after.slice(0, 25);
      const last = page.at(-1);
      const next = after.length > 25 && last !== undefined ? `${last.createdAt}:${last.id}` : null;
      return Response.json({ spores: page, cursor: next, hasMore: next !== null, total: total(), maxPage: 200 });
    };
  };
  it('lists the session’s spores on their tab as rows, whatever their status, and pages by cursor until none follows', async () => {
    const held = [
      spore({ createdAt: NOW - MINUTE }),
      spore({ id: 'sp2', observationType: 'trade_off', status: 'superseded', agentLine: 'We page by cursor.', createdAt: NOW - 2 * MINUTE }),
      ...Array.from({ length: 25 }, (_, i) => spore({ id: `spx${String(i).padStart(2, '0')}`, content: `More ${i}`, createdAt: NOW - (3 + i) * MINUTE })),
    ];
    const { requested } = server(routes({ '/api/projects/x/spores': (_, url) => sporeStore(held)(url!) }));
    mount('/p/x/sessions/s1?tab=spores');
    await screen.findByRole('list', { name: 'Spores' });
    const items = listed('Spores');
    expect(items).toHaveLength(25);
    // Its time first, its type above its line, its status under it, and the whole row leads to the spore.
    const row = within(items[0]!).getByRole('link');
    expect(row.getAttribute('href')).toBe('/p/x/spores/sp1');
    expect(row.textContent).toBe('Sep 2915:59GotchaThe cache lies after a rebase.Current');
    expect(items[1]!.textContent).toContain('Trade-off');
    expect(items[1]!.textContent).toContain('We page by cursor.');
    expect(items[1]!.textContent).toContain('Replaced');
    expect(screen.getByText('Showing 25 of 27 spores')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(listed('Spores')).toHaveLength(27));
    expect(listed('Spores').at(-1)!.textContent).toContain('More 24');
    // The last page answered no cursor: no third page is offered or read.
    expect(screen.getByText('Showing 27 of 27 spores')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(requested.filter((p) => p.startsWith('/api/projects/x/spores'))).toEqual([SPORES, `${SPORES}&cursor=${encodeURIComponent(`${NOW - 25 * MINUTE}:spx22`)}`]);
    expect(rawIdsInPage()).toEqual([]);
    cleanup();
    server(routes({ [SPORES]: () => new Response(null, { status: 500 }) }));
    mount('/p/x/sessions/s1?tab=spores');
    expect(await screen.findByText('The server had a problem')).toBeTruthy();
    expect(screen.queryByText(/No spores were saved/)).toBeNull();
  });

  it('continues after the last spore shown when spores are written between pages: none repeats, none older is skipped, and a stale total ends nothing', async () => {
    const held = Array.from({ length: 27 }, (_, i) => spore({ id: `live-${String(i).padStart(2, '0')}`, content: `Live spore ${i}`, createdAt: NOW - (i + 1) * MINUTE }));
    let reads = 0;
    // The first page counts 25: the total was read before the last two older spores were backfilled.
    const store = sporeStore(held, () => (reads === 1 ? 25 : held.length));
    server(routes({ '/api/projects/x/spores': (_, url) => {
      reads += 1;
      if (reads === 2) {
        // Between the pages a new spore arrives and an older one is backfilled.
        held.push(spore({ id: 'arrived', content: 'Arrived between pages', createdAt: NOW }));
        held.push(spore({ id: 'backfilled', content: 'Backfilled from an import', createdAt: NOW - 100 * MINUTE }));
      }
      return store(url!);
    } }));
    mount('/p/x/sessions/s1?tab=spores');
    await screen.findByRole('list', { name: 'Spores' });
    expect(listed('Spores')).toHaveLength(25);
    expect(screen.getByText('Showing 25 of 25 spores')).toBeTruthy();
    // The page answered a cursor, so more is offered whatever the total says.
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(listed('Spores')).toHaveLength(28));
    const shown = within(screen.getByRole('list', { name: 'Spores' })).getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(new Set(shown).size).toBe(28);
    expect(shown.slice(-3)).toEqual(['/p/x/spores/live-25', '/p/x/spores/live-26', '/p/x/spores/backfilled']);
    expect(shown).not.toContain('/p/x/spores/arrived');
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(reads).toBe(2);
  });

  it('filters the session’s spores by type, searches them, and says whether none were saved or none match', async () => {
    const { requested } = server(routes({
      [SPORES]: () => Response.json({ spores: [spore({})], total: 1, maxPage: 200 }),
      [`${SPORES.replace('limit=25', 'limit=25&type=decision')}`]: () => Response.json({ spores: [], total: 0, maxPage: 200 }),
      ['/api/projects/x/search?q=cache&type=spore&limit=20&observation_type=decision&status=all&session_id=s1&mode=fts']: () => Response.json({ hits: [], mode: 'fts', provider_unavailable: false, coverage: { state: 'ready', pendingBlobs: 0, horizon: null }, partial: false, asOf: 0, nextCursor: null }),
    }));
    mount('/p/x/sessions/s1?tab=spores');
    await screen.findByRole('list', { name: 'Spores' });
    // Ten choices make the searchable select: a button naming its value, then a search over the list.
    fireEvent.click(screen.getByRole('button', { name: 'Type: Every type' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Decisions' }));
    expect(await screen.findByText('No spores in this session match this filter.')).toBeTruthy();
    expect(location()).toBe('/p/x/sessions/s1?tab=spores&type=decision');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search spores' }), { target: { value: 'cache' } });
    await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?tab=spores&type=decision&q=cache'));
    await waitFor(() => expect(requested).toContain('/api/projects/x/search?q=cache&type=spore&limit=20&observation_type=decision&status=all&session_id=s1&mode=fts'));
    expect(requested.some((p) => p.startsWith('/api/projects/x/spores') && p.includes('q='))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Clear search and filters' }));
    await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?tab=spores'));
    expect(await screen.findByRole('list', { name: 'Spores' })).toBeTruthy();
    cleanup();
    server(routes({ [SPORES]: () => Response.json({ spores: [], total: 0, maxPage: 200 }) }));
    mount('/p/x/sessions/s1?tab=spores');
    expect(await screen.findByText('No spores were saved from this session yet.')).toBeTruthy();
  });

  const PLANS = '/api/projects/x/sessions/s1/plans?limit=100';
  const plan = (over: Record<string, unknown> = {}) => ({ planKey: 'plan-1', promptId: P1, title: 'Ship the thing', status: 'in_progress', content: '# Plan\n- [x] one\n- [ ] two', blobKey: null, originPath: '.claude/plans/ship.md', progress: '1/2', updatedBy: null, createdAt: NOW - 5000, updatedAt: NOW - HOUR, orderedAt: NOW - HOUR, ...over });

  it('lists the session’s plans on their tab as rows, filters them by status, searches them, and pages them', async () => {
    const { requested } = server(routes({
      '/api/projects/x/sessions/s1/plans': () => new Response(null, { status: 404 }),
      [PLANS]: () => page([plan(), plan({ planKey: 'plan-2', title: null, status: 'active', progress: 'N/A', originPath: null, updatedAt: NOW - 2 * HOUR })], 'next'),
      [`${PLANS}&cursor=next`]: () => page([plan({ planKey: 'plan-3', title: 'Third plan', status: 'completed', progress: '2/2' })]),
      [`${PLANS}&status=completed`]: () => page([plan({ planKey: 'plan-3', title: 'Third plan', status: 'completed', progress: '2/2' })]),
      ['/api/projects/x/search?q=nothing&type=plan&limit=20&status=completed&session_id=s1&mode=fts']: () => Response.json({ hits: [], mode: 'fts', provider_unavailable: false, coverage: { state: 'ready', pendingBlobs: 0, horizon: null }, partial: false, asOf: 0, nextCursor: null }),
    }));
    mount('/p/x/sessions/s1?tab=plans');
    await screen.findByRole('list', { name: 'Plans' });
    const items = listed('Plans');
    const row = within(items[0]!).getByRole('link');
    expect(row.getAttribute('href')).toBe('/p/x/plans/plan-1');
    // The status keeps its words, as the row's kind; the detail says how far its items got and where it lives.
    expect(row.textContent).toBe('Sep 2915:00In progressShip the thing1 of 2 items done · .claude/plans/ship.md');
    expect(items[1]!.textContent).toBe('Sep 2914:00OpenUntitled plan');
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(listed('Plans')).toHaveLength(3));
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    await pick('Status', 'Done');
    await waitFor(() => expect(listed('Plans').map((li) => li.textContent)).toEqual(['Sep 2915:00DoneThird plan2 of 2 items done · .claude/plans/ship.md']));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search plans' }), { target: { value: 'nothing' } });
    expect(await screen.findByText('No plans in this session match this filter.')).toBeTruthy();
    // The search keeps the status picked: a plan of another status never lands under it.
    expect(requested).toContain('/api/projects/x/search?q=nothing&type=plan&limit=20&status=completed&session_id=s1&mode=fts');
    expect(rawIdsInPage()).toEqual([]);
    cleanup();
    server(routes({ [PLANS]: () => page([]) }));
    mount('/p/x/sessions/s1?tab=plans');
    expect(await screen.findByText('No plans were captured in this session.')).toBeTruthy();
  });

  it('drops the search and the filter when another tab opens, so neither lands on a list it was not set on', async () => {
    server(routes({
      '/api/projects/x/spores?limit=25&type=gotcha&session=s1': () => Response.json({ spores: [spore({})], total: 1, maxPage: 200 }),
      '/api/projects/x/search?q=cache&type=spore&limit=20&observation_type=gotcha&status=all&session_id=s1&mode=fts': () => Response.json({ hits: [{ id: 'sp1', type: 'spore', title: 'The cache lies after a rebase.', preview: '', score: 1, created_at: NOW - MINUTE, session_id: 's1' }], mode: 'fts', provider_unavailable: false, coverage: { state: 'ready', pendingBlobs: 0, horizon: null }, partial: false, asOf: 0, nextCursor: null }),
      [PLANS]: () => page([plan()]),
    }));
    mount('/p/x/sessions/s1?tab=spores&type=gotcha&q=cache');
    await screen.findByRole('list', { name: 'Spores' });
    expect((screen.getByRole('searchbox', { name: 'Search spores' }) as HTMLInputElement).value).toBe('cache');
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Plans' }));
    await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?tab=plans'));
    expect(await screen.findByRole('list', { name: 'Plans' })).toBeTruthy();
    expect((screen.getByRole('searchbox', { name: 'Search plans' }) as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('combobox', { name: /^Status(?::|$)/ }).textContent).toBe('Every status');
  });

  describe('searching the session', () => {
    const SEARCH = '/api/projects/x/search';
    const DISTANT = '00000000-0000-7000-8000-000000000777';
    const turnOf = (promptId: string, preview: string | null = 'Please rename the project card') => ({ prompt_id: promptId, preview, text_chars: preview?.length ?? null, stored: preview === null });
    const answer = (results: unknown[], cursor: string | null = null) => Response.json({ hits: results, mode: 'fts', provider_unavailable: false, coverage: { state: 'ready', pendingBlobs: 0, horizon: null }, partial: false, asOf: 0, nextCursor: cursor });
    const hit = (over: Record<string, unknown>) => ({ id: 'h', type: 'card', title: 'Turn', preview: 'cobalt', score: 1, created_at: NOW - 2000, session_id: 's1', ...over });
    const searchRequests = (requested: string[]) => requested.filter((path) => path.startsWith(`${SEARCH}?`)).map((path) => new URL(path, 'https://s').searchParams);
    const searchBox = () => screen.findByRole('searchbox', { name: 'Search this session' });
    const results = () => screen.findByRole('list', { name: 'Matches' });

    it('searches this session’s turn cards once, lists each turn once, and opens a hit’s turn beside the matches', async () => {
      const lookup = `/api/projects/x/sessions/s1/turns?origins=user,system,agent_dispatch,hook_injected,unknown&turn=${DISTANT}`;
      const { requested } = server(routes({
        [SEARCH]: () => answer([
          hit({ id: DISTANT, prompt_id: DISTANT, preview: 'the cobalt palette', created_at: NOW - 5 * DAY, turn: turnOf(DISTANT, 'Distant turn') }),
          hit({ id: DISTANT, prompt_id: DISTANT, preview: 'the cobalt palette', created_at: NOW - 5 * DAY, turn: turnOf(DISTANT, 'Distant turn') }),
        ]),
        [lookup]: () => page([turn({ promptId: DISTANT, preview: 'Distant turn', textChars: 12, createdAt: NOW - 5 * DAY })]),
        [`/api/projects/x/sessions/s1/turns/${DISTANT}`]: () => Response.json({ prompt: { promptId: DISTANT, origin: 'user', text: 'Distant turn', blobKey: null, createdAt: NOW }, responses: [], attachments: [], plans: [], children: [], injection: null }),
      }));
      mount('/p/x/sessions/s1');
      await screen.findByTestId(`turn-${P1}`);
      fireEvent.change(await searchBox(), { target: { value: 'cobalt' } });
      const rows = within(await results()).getAllByRole('listitem');
      expect(rows).toHaveLength(1);
      expect(rows[0]!.textContent).toContain('the cobalt palette');
      expect(rows[0]!.textContent).toContain('“Distant turn”');
      expect(rows[0]!.querySelector('mark')!.textContent).toBe('cobalt');
      expect(rawIdsInPage()).toEqual([]);
      expect(searchRequests(requested).map((params) => [params.get('type'), params.get('session_id'), params.get('q'), params.get('mode'), params.get('order'), params.get('cursor')]))
        .toEqual([['card', 's1', 'cobalt', 'fts', 'time', null]]);
      expect(requested.some((path) => /\/turns\?.*&turn=/.test(path))).toBe(false);
      fireEvent.click(within(rows[0]!).getByRole('link'));
      await waitFor(() => expect(location()).toBe(`/p/x/sessions/s1?q=cobalt&turn=${DISTANT}`));
      expect(await screen.findByTestId(`turn-${DISTANT}`)).toBeTruthy();
      expect(screen.getByRole('list', { name: 'Matches' })).toBeTruthy();
      expect(requested.filter((path) => path === lookup)).toHaveLength(1);
    });

    it('starts again from the first page, by itself and once, when the server refuses the cursor it continued with', async () => {
      let reading = 0;
      const { requested } = server(routes({ [SEARCH]: (_init, url) => url!.searchParams.get('cursor') !== null
        ? Response.json({ error: 'bad_request', reasonCode: 'cursor_foreign', reason: 'not one this search returned' }, { status: 400 })
        : answer([hit({ id: P1, prompt_id: P1, preview: `cobalt reading ${++reading}`, turn: turnOf(P1) })], 'held') }));
      mount('/p/x/sessions/s1?q=cobalt');
      fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
      await waitFor(async () => expect((await results()).textContent).toContain('reading 2'));
      expect(searchRequests(requested).map((params) => params.get('cursor'))).toEqual([null, 'held', null]);
    });

    it('lists a hit with no turn in this session without a link', async () => {
      server(routes({ [SEARCH]: () => answer([hit({ id: 'loose', prompt_id: null, preview: 'cobalt outside a turn', turn: null })]) }));
      mount('/p/x/sessions/s1?q=cobalt');
      const row = within(await results()).getByRole('listitem');
      expect(row.textContent).toContain('Not placed on a turn');
      expect(within(row).queryByRole('link')).toBeNull();
    });

    it('says when nothing matches and when the search cannot start yet, and after a failure retries into the results', async () => {
      let failing = true;
      const { requested } = server(routes({
        [SEARCH]: (_init, url) => {
          if (url!.searchParams.get('q') === 'zzz') return answer([]);
          if (failing) return new Response('{"error":"down"}', { status: 500 });
          return answer([hit({ id: P1, prompt_id: P1, preview: 'back again', turn: turnOf(P1) })]);
        },
      }));
      mount('/p/x/sessions/s1');
      await screen.findByTestId(`turn-${P1}`);
      fireEvent.change(await searchBox(), { target: { value: 'z' } });
      expect(await screen.findByText('Search starts at 2 characters.')).toBeTruthy();
      expect(searchRequests(requested)).toEqual([]);
      fireEvent.change(await searchBox(), { target: { value: 'zzz' } });
      expect(await screen.findByText('No turn in this session matches “zzz”.')).toBeTruthy();
      fireEvent.change(await searchBox(), { target: { value: 'again' } });
      const retry = await screen.findByRole('button', { name: 'Retry' });
      failing = false;
      fireEvent.click(retry);
      expect(within(await results()).getByText('again')).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('follows the cursor through Show more, keeping the matches when a page fails', async () => {
      const hits = (from: number, count: number) => Array.from({ length: count }, (_, i) => hit({ id: `p${from + i}`, prompt_id: `p${from + i}`, preview: `same words ${from + i}`, created_at: NOW - 3 * HOUR + (from + i) * 1000, turn: turnOf(`p${from + i}`) }));
      let failNext = true;
      const { requested } = server(routes({
        [SEARCH]: (_init, url) => {
          const cursor = url!.searchParams.get('cursor');
          if (cursor === null) return answer(hits(0, 20), 'after-20');
          if (failNext) { failNext = false; return new Response('{"error":"down"}', { status: 500 }); }
          return answer(hits(20, 5));
        },
      }));
      mount('/p/x/sessions/s1?q=same');
      expect(within(await results()).getAllByRole('listitem')).toHaveLength(20);
      fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
      const retry = await screen.findByRole('button', { name: 'Retry' });
      expect(within(await results()).getAllByRole('listitem')).toHaveLength(20);
      fireEvent.click(retry);
      await waitFor(() => expect(within(screen.getByRole('list', { name: 'Matches' })).getAllByRole('listitem')).toHaveLength(25));
      expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
      expect(searchRequests(requested).map((params) => params.get('cursor'))).toEqual([null, 'after-20', 'after-20']);
    });

    it('holds the query in the URL, drops it when another tab opens, and returns to the outline when it is cleared', async () => {
      server(routes({
        [SEARCH]: () => answer([hit({ id: P1, prompt_id: P1, preview: 'cobalt card', turn: turnOf(P1) })]),
        '/api/projects/x/sessions/s1/commits': () => Response.json({ observations: [], release: null }),
      }));
      mount('/p/x/sessions/s1');
      await screen.findByTestId(`turn-${P1}`);
      fireEvent.change(await searchBox(), { target: { value: 'cobalt' } });
      await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?q=cobalt'));
      await results();
      expect(screen.queryByRole('list', { name: 'Conversation' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
      await waitFor(() => expect(location()).toBe('/p/x/sessions/s1'));
      expect(await screen.findByRole('list', { name: 'Conversation' })).toBeTruthy();
      expect(((await searchBox()) as HTMLInputElement).value).toBe('');
      fireEvent.change(await searchBox(), { target: { value: 'cobalt' } });
      await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?q=cobalt'));
      fireEvent.mouseDown(screen.getByRole('tab', { name: 'Outcomes' }));
      await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?tab=outcomes'));
    });
  });

  describe('a long session', () => {
    const TURNS = 400;
    const idOf = (i: number) => `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`;
    const ORIGINS: Record<number, string> = { 0: 'user', 1: 'agent_dispatch', 2: 'agent_dispatch', 3: 'system' };
    const rollup = (over: Record<string, unknown> = {}) => ({ tools: [{ name: 'Bash', count: 20 }, { name: 'Read', count: 5 }], myco: [], firstError: null, filesEdited: 0, lastRecordAt: NOW, ...over });
    const longRow = (i: number) => turn({
      promptId: idOf(i), origin: ORIGINS[i % 4], preview: `Prompt ${i}`, textChars: 9, createdAt: NOW - (TURNS - i) * MINUTE, toolCallCount: 25,
      headline: `Headline ${i}`, signal: i % 20 === 0 ? 'high' : 'low', marks: { decisions: i % 20 === 0, rejected: false, errors: false, corrections: false, openQuestions: false },
      failedTools: i % 10 === 0 ? 1 : 0, mycoCalls: i % 8 === 0 ? 2 : 0, toolRollup: rollup({ firstError: i % 10 === 0 ? `error of turn ${i}` : null }),
      lead: i % 4 === 1 ? `Task from the launching agent: Task ${i}` : i % 4 === 3 ? `Background command finished: run ${i} (exit 0)` : null,
    });
    const LONG = Array.from({ length: TURNS }, (_, i) => longRow(i));
    /** The turn list as the server answers it: newest first, 200 a page, under a filter or centred on a turn. */
    const turnList = (_init?: RequestInit, url?: URL) => {
      const q = url!.searchParams;
      const named = q.get('turn');
      if (named !== null) return page(LONG.filter((row) => row.promptId === named));
      const origins = q.get('origins')!.split(',');
      const filter = q.get('filter');
      const rows = LONG.filter((row) => origins.includes(row.origin as string) && (filter === null || (filter === 'key' ? row.signal === 'high' : filter === 'failed' ? (row.failedTools as number) > 0 : (row.mycoCalls as number) > 0))).reverse();
      const around = q.get('around');
      const start = around === null ? Number(q.get('cursor') ?? 0) : Math.max(0, rows.findIndex((row) => row.promptId === around) - 100);
      const end = start + 200;
      return page(rows.slice(start, end), end < rows.length ? String(end) : null);
    };
    /** The one answer for every read of the turn list, over the page's own fixed answers. */
    const listRoutes = (list: Routes[string]): Routes => ({
      '/api/projects/x/sessions/s1/turns': list,
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': list,
      '/api/projects/x/sessions/s1/turns?origins=agent_dispatch%2Chook_injected%2Csystem%2Cunknown%2Cuser&limit=200&order=desc': list,
    });
    const longRoutes = (over: Routes = {}) => routes({
      '/api/projects/x/sessions/s1': () => detail({ title: 'A long one' }, { counts: { ...counts, prompts: TURNS, userPrompts: 100, toolCalls: 10_000, failedTools: 40, mycoCalls: 100 }, filesEdited: 12, fileEdits: { state: 'unknown', observed: 12 } }),
      ...listRoutes(turnList),
      ...Object.fromEntries(LONG.map((row) => [`/api/projects/x/sessions/s1/turns/${row.promptId}`, () => Response.json({
        card: `Asked: ${row.preview}\nDone: Did turn ${row.promptId}\nOutcome: ${row.headline}`,
        prompt: { promptId: row.promptId, origin: row.origin, text: `Whole ${row.preview}`, blobKey: null, createdAt: row.createdAt, threadLabel: null },
        responses: [], attachments: [], plans: [], children: [], injection: null, toolCounts: { total: 25, shown: 25 },
      })])),
      ...over,
    });
    const bodyReads = (requested: string[]) => requested.filter((path) => /\/turns\/[^/?]+$/.test(path));
    const compactScreen = () => {
      const original = window.matchMedia;
      window.matchMedia = ((query: string) => ({ matches: query.includes('1023'), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
      return () => { window.matchMedia = original; };
    };

    it('reads the outline a page at a time and no body but the open turn’s, whatever is listed', async () => {
      const { requested } = server(longRoutes());
      mount('/p/x/sessions/s1');
      const newest = idOf(396);
      expect(await screen.findByTestId(`turn-${newest}`)).toBeTruthy();
      const list = screen.getByRole('list', { name: 'Conversation' });
      expect(within(list).getAllByRole('link')).toHaveLength(100);
      expect(screen.getByTestId(`row-${newest}`).getAttribute('aria-current')).toBe('true');
      const counted = document.querySelector('[data-session-counts]')!.textContent!;
      for (const words of ['400 turns', '100 from you', '10,000 tool calls', '40 tool calls failed', '100 Myco calls', 'At least 12 files edited']) expect(counted).toContain(words);
      await waitFor(() => expect(bodyReads(requested)).toEqual([`/api/projects/x/sessions/s1/turns/${newest}`]));
      expect(requested.some((path) => path.includes('/tool-calls'))).toBe(false);
      // A row and j and k each open one turn, stepping within the list; k stops at its top.
      fireEvent.click(screen.getByTestId(`row-${idOf(392)}`));
      expect(await screen.findByTestId(`turn-${idOf(392)}`)).toBeTruthy();
      fireEvent.keyDown(document.body, { key: 'j' });
      expect(await screen.findByTestId(`turn-${idOf(388)}`)).toBeTruthy();
      expect(location()).toBe(`/p/x/sessions/s1?turn=${idOf(388)}`);
      fireEvent.keyDown(document.body, { key: 'k' });
      expect(await screen.findByTestId(`turn-${idOf(392)}`)).toBeTruthy();
      expect([...new Set(bodyReads(requested))]).toEqual([newest, idOf(392), idOf(388)].map((id) => `/api/projects/x/sessions/s1/turns/${id}`));
    });

    it('switches filter on the server, showing the first error under Failures and system turns small under Everything', async () => {
      const { requested } = server(longRoutes());
      mount('/p/x/sessions/s1');
      await screen.findByTestId(`turn-${idOf(396)}`);
      fireEvent.click(within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name: 'Failures' }));
      await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?filter=failed'));
      expect((await screen.findByTestId(`row-${idOf(390)}`)).textContent).toContain('error of turn 390');
      expect(screen.getByTestId(`row-${idOf(390)}`).textContent).toContain('1 failed');
      expect(requested.some((path) => path.includes('&filter=failed'))).toBe(true);
      fireEvent.click(within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name: 'Key moments' }));
      expect((await screen.findByTestId(`row-${idOf(380)}`)).textContent).toContain('Decision');
      expect(screen.queryByText('error of turn 380')).toBeNull();
      fireEvent.click(within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name: 'Everything' }));
      expect((await screen.findByTestId(`row-${idOf(399)}`)).getAttribute('data-background')).toBe('');
      expect(screen.getByTestId(`row-${idOf(398)}`).textContent).toContain('Another agent');
      // A turn no person typed leads with what it was, its headline after.
      expect(screen.getByTestId(`row-${idOf(399)}`).textContent).toContain('Background command finished: run 399 (exit 0) — Headline 399');
      expect(screen.getByTestId(`row-${idOf(397)}`).textContent).toMatch(/^[^]*Task from the launching agent: Task 397Headline 397(?![^]*Another agent)/);
      // A header count opens its filter, and the files count its tab.
      fireEvent.click(screen.getByRole('button', { name: /40 tool calls failed/ }));
      await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?filter=failed'));
      fireEvent.click(screen.getByRole('button', { name: /At least 12 files edited/ }));
      await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?tab=files'));
    });

    it('opens on every turn when the session has few typed prompts, without reading the typed list', async () => {
      const { requested } = server(longRoutes({ '/api/projects/x/sessions/s1': () => detail({ title: 'A worker' }, { counts: { ...counts, prompts: TURNS, userPrompts: 1 } }) }));
      mount('/p/x/sessions/s1');
      expect(await screen.findByTestId(`row-${idOf(398)}`)).toBeTruthy();
      expect(requested.some((path) => path.includes('origins=user&'))).toBe(false);
      expect((within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name: 'Everything' })).getAttribute('aria-pressed')).toBe('true');
    });

    it('keeps ?turn= links working by opening the outline around the turn, and under Everything for a turn a person did not type', async () => {
      const target = idOf(40);
      const { requested } = server(longRoutes());
      mount(`/p/x/sessions/s1?turn=${target}`);
      expect(await within(await screen.findByTestId(`turn-${target}`)).findByText('Whole Prompt 40')).toBeTruthy();
      expect((await screen.findByTestId(`row-${target}`)).getAttribute('aria-current')).toBe('true');
      const around = requested.filter((path) => path.includes(`&around=${target}`));
      expect(around).toHaveLength(1);
      expect(around[0]).toContain('origins=user');
      expect(requested.some((path) => path.includes('/turns?origins=user&limit=200&order=desc') && !path.includes('around'))).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Go to newest' }));
      expect(await screen.findByTestId(`row-${idOf(396)}`)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Go to newest' })).toBeNull();
      cleanup();

      const dispatched = idOf(41);
      const wider = server(longRoutes());
      mount(`/p/x/sessions/s1?turn=${dispatched}`);
      expect(await screen.findByTestId(`row-${dispatched}`)).toBeTruthy();
      expect(wider.requested.some((path) => path.includes(`&around=${dispatched}`) && path.includes('agent_dispatch'))).toBe(true);
      expect(within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name: 'Everything' }).getAttribute('aria-pressed')).toBe('true');
      cleanup();

      server(longRoutes());
      mount(`/p/x/sessions/s1?turn=${idOf(9999)}`);
      expect(await screen.findByText('This turn is not in this session.')).toBeTruthy();
    });

    it('shows only the tools count for a null rollup, and the prompt with “Not summarized yet” for a null headline', async () => {
      const pending = turn({ promptId: P1, preview: 'open the PR', toolCallCount: 12, failedTools: 0, toolRollup: null, headline: null });
      const mechanical = turn({ promptId: P2, preview: 'yes', toolCallCount: 0, headline: 'mechanical turn (too short)', signal: 'none', createdAt: NOW - 5000 });
      server(routes({
        ...listRoutes(() => page([pending, mechanical])),
        [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({
          prompt: { promptId: P1, origin: 'user', text: 'open the PR', blobKey: null, createdAt: NOW }, responses: [], attachments: [], plans: [], children: [], injection: null, card: null,
          tools: { complete: true, total: 12, failed: 0, byTool: [{ toolName: 'Bash', count: 12 }], failures: [], files: [], myco: [] },
        }),
        [`/api/projects/x/sessions/s1/turns/${P2}`]: () => Response.json({ prompt: { promptId: P2, origin: 'user', text: 'yes', blobKey: null, createdAt: NOW }, responses: [], attachments: [], plans: [], children: [], injection: null, card: 'Asked: \nDone: mechanical turn (too short)\nOutcome: ' }),
      }));
      mount('/p/x/sessions/s1');
      const row = await screen.findByTestId(`row-${P1}`);
      expect(row.textContent).toContain('open the PR');
      expect(row.textContent).toContain('Not summarized yet');
      expect(row.textContent).toContain('12 calls');
      const reader = await screen.findByTestId(`turn-${P1}`);
      expect((await within(reader).findByTestId('tool-counts')).textContent).toBe('12 calls');
      expect(within(reader).getByTestId('what-happened').textContent).toContain('Waiting for Myco to summarize this turn.');
      // A turn triage carded is not waiting for a summary and says nothing of mechanism.
      expect(screen.getByTestId(`row-${P2}`).textContent).not.toContain('Not summarized yet');
      expect(document.body.textContent).not.toContain('mechanical');
      fireEvent.click(screen.getByTestId(`row-${P2}`));
      const quiet = await screen.findByTestId(`turn-${P2}`);
      await within(quiet).findByText('yes');
      await waitFor(() => expect(within(quiet).queryByRole('status')).toBeNull());
      expect(within(quiet).queryByTestId('what-happened')).toBeNull();
    });

    it('shows what happened from the card and the turn’s tool use in brief, saying when the lists cover only the first calls', async () => {
      const card = encodeCard({
        asked: 'Build it', done: 'Implemented the sweep.\nOutcome: kept inside Done', outcome: 'Done',
        decisions: [{ decision: 'Off by default', reason: 'A sweep deletes data' }], rejected: [{ approach: 'A lifecycle rule', reason: '' }],
        errors: [{ error: 'a blob was deleted', fix: 'Read manifests first' }], corrections: [{ wrong: 'Counts rows', right: 'Sums bytes' }],
        files: ['src/card-file.ts', 'src/other, named.ts'], commands: ['npm test -- sweep'], open_questions: ['Pause the whole sweep?'],
      });
      expect(parseCard(card)).toEqual({
        done: 'Implemented the sweep.\nOutcome: kept inside Done', outcome: 'Done',
        decisions: [{ text: 'Off by default', detail: 'A sweep deletes data' }], rejected: [{ text: 'A lifecycle rule', detail: '' }],
        errors: [{ text: 'a blob was deleted', detail: 'Read manifests first' }], corrections: [{ text: 'Counts rows', detail: 'Sums bytes' }],
        files: ['src/card-file.ts', 'src/other, named.ts'], commands: ['npm test -- sweep'], openQuestions: ['Pause the whole sweep?'],
      });
      expect(parseCard('Not a card')).toBeNull();
      const failure = { toolCallId: 'f1', promptId: P1, toolName: 'Bash', mycoTool: null, mycoOp: null, inputPreview: 'npm test', inputBytes: 8, inputTruncated: false, inputBlobKey: null, outputPreview: null, outputBlobKey: null, success: false, outcome: 'failed', errorMessage: 'FAIL sweep-batch', durationMs: null, filesAffected: null, createdAt: NOW, orderedAt: NOW };
      const { requested } = server(routes({
        ...listRoutes(() => page([turn({
          headline: 'Built the sweep', signal: 'high', marks: { decisions: true, rejected: true, errors: true, corrections: true, openQuestions: true },
          toolCallCount: 1204, failedTools: 41, mycoCalls: 20,
          toolRollup: rollup({ tools: [{ name: 'Bash', count: 498 }, { name: 'Read', count: 366 }, { name: 'mcp__github__create_issue', count: 2 }, { name: 'mcp__myco__myco_search', count: 6 }, { name: 'other', count: 332 }], myco: [{ name: 'myco_search', count: 6, failed: 1 }], filesEdited: 3 }),
        })])),
        [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({
          prompt: { promptId: P1, origin: 'user', text: 'Build it.', blobKey: null, createdAt: NOW }, responses: [{ responseId: 'a', text: 'Earlier word', blobKey: null, createdAt: NOW }, { responseId: 'b', text: 'Last word', blobKey: null, createdAt: NOW }], attachments: [], plans: [], children: [], injection: null,
          card, cardPartial: true, toolCounts: { total: 1204, shown: 300 },
          tools: { complete: false, total: 300, failed: 1, byTool: [], failures: [failure], files: ['a.ts', 'b.ts', 'c.ts'], filesNamed: 9, myco: [] },
        }),
      }));
      mount('/p/x/sessions/s1');
      const row = await screen.findByTestId(`row-${P1}`);
      for (const mark of ['Decision', 'Rejected', 'Corrected', 'Fixed', 'Open question', '41 failed', 'Myco 20', '1,204 calls']) expect(row.textContent).toContain(mark);
      const reader = await screen.findByTestId(`turn-${P1}`);
      const happened = await within(reader).findByTestId('what-happened');
      expect(within(happened).getByText('Summary written from part of the turn.')).toBeTruthy();
      for (const words of ['Implemented the sweep.', 'Off by default', 'Why: A sweep deletes data', 'Counts rows', 'Sums bytes', 'src/card-file.ts', 'src/other, named.ts', 'npm test -- sweep', 'Pause the whole sweep?']) expect(happened.textContent).toContain(words);
      expect(within(reader).getByText('Key moment')).toBeTruthy();
      expect(within(reader).getByText('Last word')).toBeTruthy();
      expect(within(reader).queryByText('Earlier word')).toBeNull();
      expect(within(reader).getByRole('button', { name: '1 earlier reply' })).toBeTruthy();
      expect(within(reader).getByTestId('tool-counts').textContent).toBe('1,204 calls · 41 failed · Bash 498 · Read 366 · github: create_issue 2 · other 332');
      expect(within(reader).getByTestId('tool-partial').textContent).toContain('showing the first 300 of 1,204 calls');
      expect(within(reader).getByText('myco_search ×6 · 1 failed')).toBeTruthy();
      expect(within(reader).getByTestId('failed-call-f1').textContent).toContain('FAIL sweep-batch');
      expect(within(reader).getByText('Showing the first 1 of 41 failures. All tool calls has the rest.')).toBeTruthy();
      expect(within(reader).getByText('3 files edited · 9 named')).toBeTruthy();
      expect(within(reader).queryByText('a.ts')).toBeNull();
      expect(within(reader).getByTestId('tool-calls-toggle').textContent).toBe('All 1,204 tool calls');
      expect(requested.some((path) => path.includes('/tool-calls'))).toBe(false);
    });

    it('lists the files the session’s tools named by kind, each opening its last turn, and says what it cannot see', async () => {
      const { requested } = server(routes({
        '/api/projects/x/sessions/s1/files': (_init, url) => {
          const kind = url!.searchParams.get('kind');
          if (kind === 'read') return Response.json({ files: [], nextCursor: null, capped: true, shellEditsUnseen: true });
          return url!.searchParams.has('cursor')
            ? Response.json({ files: [{ path: 'src/later.ts', calls: 1, edits: 1, lastTurn: null }], nextCursor: null, capped: true, shellEditsUnseen: true })
            : Response.json({ files: [{ path: 'src/core/retention-sweep.ts', calls: 37, edits: 12, lastTurn: P1 }], nextCursor: 'more', capped: false, shellEditsUnseen: true });
        },
      }));
      mount('/p/x/sessions/s1?tab=files');
      const list = await screen.findByRole('list', { name: 'Files' });
      expect(requested).toContain('/api/projects/x/sessions/s1/files?kind=edited');
      expect(screen.getByText(/A change made through a shell command does not appear here/)).toBeTruthy();
      const row = within(list).getByRole('link');
      expect(row.textContent).toContain('src/core/retention-sweep.ts');
      expect(row.textContent).toContain('37');
      expect(row.getAttribute('href')).toBe(`/p/x/sessions/s1?turn=${P1}`);
      expect(screen.queryByText(/first 500 files/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
      expect(await within(list).findByText('src/later.ts')).toBeTruthy();
      expect(screen.getByText(/first 500 files/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Only read' }));
      // An empty kind in a capped session speaks only for the files kept, and still says some were not.
      expect(await screen.findByText('None of the files Myco kept for this session was only read.')).toBeTruthy();
      expect(screen.getByText(/first 500 files/)).toBeTruthy();
      expect(location()).toBe('/p/x/sessions/s1?tab=files&kind=read');
      fireEvent.click(screen.getByRole('button', { name: 'All' }));
      await waitFor(() => expect(requested).toContain('/api/projects/x/sessions/s1/files?kind=all'));
    });

    it('lists the files turn summaries name when the agent reports no file edits', async () => {
      server(routes({ '/api/projects/x/sessions/s1/files': () => Response.json({ files: [], nextCursor: null, capped: false, shellEditsUnseen: true, namedInSummaries: ['src/a.ts', 'src/b.ts'] }) }));
      mount('/p/x/sessions/s1?tab=files');
      const named = await screen.findByRole('region', { name: 'Named in turn summaries' });
      expect(within(named).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['src/a.ts', 'src/b.ts']);
    });

    it('on a narrow screen shows the list with no body read, then the turn alone with a way back', async () => {
      const restore = compactScreen();
      try {
        const { requested } = server(longRoutes());
        const client = mount('/p/x/sessions/s1');
        const row = await screen.findByTestId(`row-${idOf(392)}`);
        await waitFor(() => expect(client.isFetching()).toBe(0));
        expect(bodyReads(requested)).toEqual([]);
        row.focus();
        fireEvent.click(row);
        const reader = await screen.findByTestId(`turn-${idOf(392)}`);
        // The row goes with the list, so focus moves to the turn, and returns to the row with the list.
        await waitFor(() => expect(document.activeElement).toBe(reader));
        expect(screen.queryByRole('list', { name: 'Conversation' })).toBeNull();
        expect(screen.queryByRole('tablist')).toBeNull();
        expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
        fireEvent.click(within(reader).getByRole('button', { name: '← Turns' }));
        expect(await screen.findByRole('list', { name: 'Conversation' })).toBeTruthy();
        expect(screen.getByRole('heading', { level: 1 })).toBeTruthy();
        expect(location()).toBe('/p/x/sessions/s1');
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId(`row-${idOf(392)}`)));
      } finally {
        restore();
      }
    });
  });

  const COMMITS = '/api/projects/x/sessions/s1/commits';
  const START_SHA = `a1b2c3d${'0'.repeat(33)}`;
  const END_SHA = `e4f5a6b${'1'.repeat(33)}`;
  const observed = (point: 'session_start' | 'session_end', headSha: string, over: Record<string, unknown> = {}) =>
    ({ point, headSha, branch: 'main', changes: 'none', capturedAt: point === 'session_start' ? NOW - HOUR : NOW - 20 * MINUTE, ...over });
  const releaseCheck = (over: Record<string, unknown> = {}) => ({
    state: 'released', basisKind: 'github_pr_squash', basisRef: 'refs/tags/myco/v2.0.3', releasePrNumber: 1897, checkedAt: NOW - 10 * MINUTE,
    covers: { point: 'session_end', current: true }, ...over,
  });
  const outcomes = async (body: unknown) => {
    server(routes({ [COMMITS]: () => Response.json(body) }));
    mount('/p/x/sessions/s1?tab=outcomes');
    await screen.findByRole('list', { name: 'Outcomes' });
    return listed('Outcomes').map((li) => li.textContent);
  };

  it('lists the commits the session started and ended on, with the release check on the end it classified, and copies a whole commit', async () => {
    expect(await outcomes({ observations: [observed('session_start', START_SHA), observed('session_end', END_SHA)], release: releaseCheck() })).toEqual([
      'Sep 2915:00CommitStarted at a1b2c3d on mainCopy commit',
      'Sep 2915:40CommitEnded at e4f5a6bReleased · myco/v2.0.3 · PR #1897 · checked 10 min agoCopy commit',
    ]);
    // A list too short to need one has no filter or search.
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(rawIdsInPage()).toEqual([]);
    const copied: string[] = [];
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
    try {
      fireEvent.click(within(listed('Outcomes')[1]!).getByRole('button', { name: 'Copy commit' }));
      await waitFor(() => expect(copied).toEqual([END_SHA]));
    } finally {
      if (clipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard'); else Object.defineProperty(navigator, 'clipboard', clipboard);
    }
  });

  it('says equal start and end commits are the same, and words a dirty end and an end whose changes could not be read', async () => {
    expect(await outcomes({
      observations: [observed('session_start', START_SHA), observed('session_end', START_SHA, { changes: 'uncommitted' })],
      release: releaseCheck({ state: 'unknown', basisKind: 'dirty_worktree', basisRef: null, releasePrNumber: null }),
    })).toEqual([
      'Sep 2915:00CommitStarted at a1b2c3d on mainCopy commit',
      'Sep 2915:40CommitEnded at a1b2c3d, uncommitted changesStart and end HEAD are the same · Release unknown: the session ended with uncommitted changes · checked 10 min agoCopy commit',
    ]);
    cleanup();
    expect((await outcomes({
      observations: [observed('session_start', START_SHA), observed('session_end', START_SHA, { branch: null })],
      release: releaseCheck(),
    }))[1]).toContain('Placed by the starting commit');
    cleanup();
    expect(await outcomes({ observations: [observed('session_end', END_SHA, { changes: 'unreadable' })], release: null })).toEqual([
      'Sep 2915:40CommitEnded at e4f5a6b, whether it had uncommitted changes was not reportedCopy commit',
    ]);
  });

  it('puts a release check that covers an earlier end commit, or names no source, on a row of its own and on no commit', async () => {
    expect(await outcomes({
      observations: [observed('session_end', END_SHA)],
      release: releaseCheck({ covers: { point: 'session_end', current: false }, checkedAt: NOW - 30 * MINUTE }),
    })).toEqual([
      'Sep 2915:30Release checkRelease check covers an earlier end commitReleased · myco/v2.0.3 · PR #1897 · checked 30 min ago',
      'Sep 2915:40CommitEnded at e4f5a6bCopy commit',
    ]);
    cleanup();
    expect(await outcomes({
      observations: [observed('session_end', END_SHA)],
      release: releaseCheck({ basisKind: 'git_ancestry', releasePrNumber: null, covers: null }),
    })).toEqual([
      'Sep 2915:40CommitEnded at e4f5a6bCopy commit',
      'Sep 2915:50Release checkRelease check source not recordedReleased · myco/v2.0.3 · checked 10 min ago',
    ]);
  });

  it('words every release state the check records', () => {
    const at = { checkedAt: NOW - 2 * HOUR, covers: null, releasePrNumber: null };
    expect([
      { state: 'merged_unreleased', basisKind: 'git_ancestry', basisRef: 'main' },
      { state: 'not_on_release_line', basisKind: 'git_ancestry', basisRef: null },
      { state: 'unknown', basisKind: 'missing_git_evidence', basisRef: null, reason: 'GitHub could not find the captured commit or establish its release through a pull request' },
      { state: 'unknown', basisKind: 'ref_check_failed', basisRef: null },
      { state: 'unreconciled', basisKind: 'configuration', basisRef: null },
    ].map((r) => containmentWords({ ...at, ...r }, NOW))).toEqual([
      'Merged, not released · main · checked 2 h ago',
      'Not on a release line · checked 2 h ago',
      'Release unknown: Myco can’t tell whether this commit shipped · GitHub could not find the captured commit or establish its release through a pull request · checked 2 h ago',
      'Release unknown: not every release could be checked · checked 2 h ago',
      'Not checked: no release refs are set · checked 2 h ago',
    ]);
  });

  it('says nothing was recorded in a session without commits or reports, and opens the tab from another with its filter dropped', async () => {
    server(routes({
      '/api/projects/x/spores?limit=25&type=gotcha&session=s1': () => Response.json({ spores: [spore({})], total: 1, maxPage: 200 }),
      '/api/projects/x/search?q=cache&type=spore&limit=20&observation_type=gotcha&status=all&session_id=s1&mode=fts': () => Response.json({ hits: [{ id: 'sp1', type: 'spore', title: 'The cache lies after a rebase.', preview: '', score: 1, created_at: NOW - MINUTE, session_id: 's1' }], mode: 'fts', provider_unavailable: false, coverage: { state: 'ready', pendingBlobs: 0, horizon: null }, partial: false, asOf: 0, nextCursor: null }),
      [COMMITS]: () => Response.json({ observations: [], release: null }),
    }));
    mount('/p/x/sessions/s1?tab=spores&type=gotcha&q=cache');
    await screen.findByRole('list', { name: 'Spores' });
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Outcomes' }));
    await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?tab=outcomes'));
    expect(await screen.findByText('Nothing was recorded for this session.')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Outcomes' }).getAttribute('aria-selected')).toBe('true');
  });

  it('says the outcomes could not be read and reads them again on request', async () => {
    let fail = true;
    server(routes({ [COMMITS]: () => (fail ? new Response(null, { status: 500 }) : Response.json({ observations: [observed('session_end', END_SHA)], release: null })) }));
    mount('/p/x/sessions/s1?tab=outcomes');
    expect(await screen.findByText('The server had a problem')).toBeTruthy();
    const retry = screen.getByRole('button', { name: 'Retry' });
    fail = false;
    fireEvent.click(retry);
    await screen.findByRole('list', { name: 'Outcomes' });
    expect(listed('Outcomes').map((li) => li.textContent)).toEqual(['Sep 2915:40CommitEnded at e4f5a6bCopy commit']);
  });

  const ARTIFACTS = '/api/projects/x/sessions/s1/artifacts';
  const reported = (id: string, kind: string, artifactId: string, url: string, linked: boolean, reportedAt: number) => ({ id, kind, artifactId, url, linked, reportedAt });

  it('lists what the session reported it created beside its commits, by time, linking only the hosts the read names, and copies a link', async () => {
    server(routes({
      [COMMITS]: () => Response.json({ observations: [observed('session_start', START_SHA), observed('session_end', END_SHA)], release: null }),
      [ARTIFACTS]: () => Response.json({ rows: [
        reported('a1', 'pr', '1931', 'https://github.com/o/r/pull/1931', true, NOW - 30 * MINUTE),
        reported('a2', 'deploy', 'dep_7', 'https://myco.example.workers.dev/', false, NOW - 25 * MINUTE),
        reported('a3', 'tag', 'v2.0.0', 'https://github.com/o/r/releases/tag/v2.0.0', true, NOW - 10 * MINUTE),
      ], cursor: null }),
    }));
    mount('/p/x/sessions/s1?tab=outcomes');
    await screen.findByRole('list', { name: 'Outcomes' });
    expect(listed('Outcomes').map((li) => li.textContent)).toEqual([
      'Sep 2915:00CommitStarted at a1b2c3d on mainCopy commit',
      'Sep 2915:30Pull request#1931https://github.com/o/r/pull/1931Copy link',
      'Sep 2915:35Deploydep_7https://myco.example.workers.dev/Copy link',
      'Sep 2915:40CommitEnded at e4f5a6bCopy commit',
      'Sep 2915:50Tagv2.0.0https://github.com/o/r/releases/tag/v2.0.0Copy link',
    ]);
    expect(within(listed('Outcomes')[1]!).getByRole('link', { name: 'https://github.com/o/r/pull/1931' }).getAttribute('href')).toBe('https://github.com/o/r/pull/1931');
    expect(within(listed('Outcomes')[2]!).queryByRole('link')).toBeNull();
    expect(rawIdsInPage()).toEqual([]);
    const copied: string[] = [];
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
    try {
      fireEvent.click(within(listed('Outcomes')[2]!).getByRole('button', { name: 'Copy link' }));
      await waitFor(() => expect(copied).toEqual(['https://myco.example.workers.dev/']));
    } finally {
      if (clipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard'); else Object.defineProperty(navigator, 'clipboard', clipboard);
    }
  });

  it('holds back a commit later than the last report loaded until the rest are loaded, and never moves a row already shown', async () => {
    server(routes({
      [COMMITS]: () => Response.json({ observations: [observed('session_start', START_SHA), observed('session_end', END_SHA)], release: null }),
      [ARTIFACTS]: (_init, url) => Response.json(url!.searchParams.get('cursor') === null
        ? { rows: [reported('a1', 'issue', '12', 'https://github.com/o/r/issues/12', true, NOW - 50 * MINUTE)], cursor: 'next' }
        : { rows: [reported('a2', 'release', 'v1', 'https://github.com/o/r/releases/tag/v1', true, NOW - 30 * MINUTE)], cursor: null }),
    }));
    mount('/p/x/sessions/s1?tab=outcomes');
    await screen.findByRole('list', { name: 'Outcomes' });
    expect(listed('Outcomes').map((li) => li.textContent)).toEqual([
      'Sep 2915:00CommitStarted at a1b2c3d on mainCopy commit',
      'Sep 2915:10Issue#12https://github.com/o/r/issues/12Copy link',
    ]);
    fireEvent.click(screen.getByRole('button', { name: /Show more/ }));
    await waitFor(() => expect(listed('Outcomes')).toHaveLength(4));
    expect(listed('Outcomes').map((li) => li.textContent)).toEqual([
      'Sep 2915:00CommitStarted at a1b2c3d on mainCopy commit',
      'Sep 2915:10Issue#12https://github.com/o/r/issues/12Copy link',
      'Sep 2915:30Releasev1https://github.com/o/r/releases/tag/v1Copy link',
      'Sep 2915:40CommitEnded at e4f5a6bCopy commit',
    ]);
  });

  it('says the outcomes could not be read when the reports could not be, and reads them again on request', async () => {
    let fail = true;
    server(routes({
      [COMMITS]: () => Response.json({ observations: [], release: null }),
      [ARTIFACTS]: () => (fail ? new Response(null, { status: 500 }) : Response.json({ rows: [reported('a1', 'pr', '7', 'https://github.com/o/r/pull/7', true, NOW - 30 * MINUTE)], cursor: null })),
    }));
    mount('/p/x/sessions/s1?tab=outcomes');
    expect(await screen.findByText('The server had a problem')).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('list', { name: 'Outcomes' });
    expect(listed('Outcomes').map((li) => li.textContent)).toEqual(['Sep 2915:30Pull request#7https://github.com/o/r/pull/7Copy link']);
  });

  it('labels envelope-only prompt previews and attachment groups with the first chip', async () => {
    const preview = '<local-command-stdout>tool output</local-command-stdout>';
    expect(promptPreview({ preview, textChars: preview.length, blobKey: null }, 'claude-code')).toBe('Command output');
    server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ preview, textChars: preview.length })]),
      '/api/projects/x/sessions/s1/turns?origins=agent_dispatch%2Chook_injected%2Csystem%2Cunknown%2Cuser&limit=200&order=desc': () => page([turn({ preview, textChars: preview.length })]),
    }));
    mount('/p/x/sessions/s1?raw=attachments');
    const attachments = await screen.findByRole('region', { name: 'Attachments' });
    const group = await within(attachments).findByRole('region', { name: 'Command output', exact: true });
    expect(within(group).getByText('Command output', { exact: true })).toBeTruthy();
    expect(within(group).getByRole('img', { name: 'a screenshot' })).toBeTruthy();
    expect(within(group).getByRole('list', { name: 'Attachments of Command output' })).toBeTruthy();
  });

  it('preserves unclosed leading markup verbatim in the full turn body', async () => {
    const text = '<skill> handling is broken';
    server(routes({
      [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({
        prompt: { promptId: P1, origin: 'user', promptKind: null, parentPromptId: null, threadLabel: null, text, blobKey: null, createdAt: NOW },
        responses: [], attachments: [], plans: [], children: [], injection: null,
      }),
    }));
    mount('/p/x/sessions/s1');
    const row = await screen.findByTestId(`turn-${P1}`);
    expect(await within(row).findByText(text, { exact: true })).toBeTruthy();
    expect(within(row).queryByRole('button', { name: 'Skill', exact: true })).toBeNull();
  });

  it('folds the transcript, context and attachments into Raw data, links the transcript by piece, and never fetches its bytes', async () => {
    const { requested } = server(routes());
    mount('/p/x/sessions/s1?about=1');
    const raw = await screen.findByRole('region', { name: 'Raw data' });
    expect(requested.some((p) => p.endsWith('/transcript'))).toBe(false);
    const errors = spyOn(console, 'error');
    try {
      fireEvent.click(within(raw).getByRole('button', { name: 'Raw data' }));
      const transcript = await within(raw).findByRole('region', { name: 'Transcript files' });
      expect(await within(transcript).findByText('The session’s transcript')).toBeTruthy();
      expect(transcript.textContent).toContain('7.0 MB · 2 pieces');
      expect(within(transcript).getAllByRole('link', { name: /^bytes / }).map((a) => a.getAttribute('href'))).toEqual([BLOB(KEY_SEG), BLOB(KEY_SEG)]);
      expect(requested).not.toContain(BLOB(KEY_SEG));
      expect(await within(raw).findByText('At the session’s start')).toBeTruthy();
      expect(within(raw).getAllByText('For a sub-agent')).toHaveLength(2);
      expect(errors.mock.calls.flat().some(value => String(value).includes('same key'))).toBe(false);
    } finally { errors.mockRestore(); }
    // Attachments sit under the prompt that carried them; those on prompts the conversation does not list share one group, and untied ones sit last.
    const attachments = within(raw).getByRole('region', { name: 'Attachments' });
    await within(attachments).findByRole('img', { name: 'a screenshot' });
    const groups = within(attachments).getAllByRole('region');
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['Please rename the project card', 'Other prompts in this session', 'Not placed on a turn']);
    expect(within(groups[0]!).getByRole('link', { name: 'Open the prompt' }).getAttribute('href')).toBe(`/p/x/sessions/s1?turn=${P1}`);
    expect(within(groups[0]!).getByRole('img', { name: 'a screenshot' }).getAttribute('src')).toBe('/api/projects/x/processed/attachment/a1');
    expect(within(groups[2]!).getByText('Download a diagram').getAttribute('href')).toBe('/api/projects/x/processed/attachment/a2');
  });

  it('sends a link to an old tab to the raw data, open at that part', async () => {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this.getAttribute('data-raw') ?? ''); };
    try {
      server(routes());
      mount('/p/x/sessions/s1?tab=transcript');
      await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?raw=transcript'));
      const raw = await screen.findByRole('region', { name: 'Raw data' });
      expect(within(raw).getByRole('button', { name: 'Raw data' }).getAttribute('aria-expanded')).toBe('true');
      await waitFor(() => expect(scrolled).toContain('transcript'));
      cleanup();
      mount('/p/x/sessions/s1?tab=attachments&turn=t');
      await waitFor(() => expect(location()).toBe('/p/x/sessions/s1?turn=t&raw=attachments'));
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('words a transcript’s state by what the reader can do with it', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ fidelity: 'no_tool_results' }, 'Read; this format may leave out some tool results'],
      [{ fidelity: 'no_tool_results', parseError: 'parse', parseFailedAt: NOW }, 'Could not be read in full'],
      [{ replyUnfinished: true }, 'The latest reply appears here once it is complete.'],
      [{ fidelity: 'no_tool_results', parsedOffset: 1_000_000, parseWarning: { branch: 'foreign_session_record', offset: 12 } }, 'Still being read'],
    ];
    for (const [over, words] of cases) {
      const payload = transcriptPayload();
      const record = { ...payload.transcript, ...over };
      server(routes({ '/api/projects/x/sessions/s1/transcript': () => Response.json({ ...payload, transcript: record, transcripts: [record, { ...record, transcriptId: 'tx2', role: 'subagent', segments: [] }] }) }));
      mount('/p/x/sessions/s1?raw=transcript');
      expect((await screen.findAllByText(words)).length).toBe(2);
      if (over.parseWarning !== undefined) expect(screen.getAllByText('A record names a different session. First seen at byte 12.')).toHaveLength(2);
      expect(screen.getByText('A sub-agent’s transcript')).toBeTruthy();
      cleanup();
    }
    // An answer that carries no list reads as nothing captured, never a broken page.
    server(routes({ '/api/projects/x/sessions/s1/transcript': () => Response.json({ transcript: { transcriptId: 'tx1', sessionId: 's1', size: 1, segmentCount: 0 }, segments: [] }) }));
    mount('/p/x/sessions/s1?raw=transcript');
    expect(await screen.findByText('No transcript captured.')).toBeTruthy();
  });

  it('explains raw transcript privacy and does not request raw bytes when permission is absent', async () => {
    const viewer = dashboardMe(ADMIN);
    const denied = { ...viewer, permissions: { ...viewer.permissions, raw: { scope: 'none', reason: 'Raw uploads are private to their uploader.' } } };
    const { requested } = server(routes({}, denied));
    mount('/p/x/sessions/s1?raw=transcript');
    expect(await screen.findByText('Raw uploads are private to their uploader.')).toBeTruthy();
    expect(requested.some((path) => path.endsWith('/transcript'))).toBe(false);

    cleanup();
    server(routes({ '/api/projects/x/sessions/s1/transcript': () => Response.json({ error: 'forbidden' }, { status: 403 }) }));
    mount('/p/x/sessions/s1?raw=transcript');
    expect(await screen.findByText('Raw transcripts are private to the member whose machine uploaded them.')).toBeTruthy();
  });

  it('answers a session the server does not hold with not found, never forbidden', async () => {
    server(base());
    mount('/p/x/sessions/gone');
    expect(await screen.findByText('Not found')).toBeTruthy();
    expect(screen.queryByText(/forbidden/i)).toBeNull();
  });

  it('cuts a folded prompt at the preview length and names stored text', () => {
    expect(promptPreview({ preview: 'short', textChars: 5, blobKey: null })).toBe('short');
    expect(promptPreview({ preview: 'x'.repeat(160), textChars: 400, blobKey: null })).toBe(`${'x'.repeat(PROMPT_PREVIEW_CHARS)}…`);
    expect(promptPreview({ preview: 'line one\n\nline   two', textChars: 19, blobKey: null })).toBe('line one line two');
    expect(promptPreview({ preview: null, textChars: null, blobKey: KEY_TEXT })).toBe('Stored text');
    expect(promptPreview({ preview: null, textChars: null, blobKey: null })).toBe('(no prompt)');
  });
  it('opens descendants only on request and never refetches embedded child bodies', async () => {
    const body = (id: string, text: string, children: unknown[] = []) => ({
      prompt: { promptId: id, origin: 'agent_dispatch', promptKind: null, parentPromptId: P1, threadLabel: null, text, blobKey: null, createdAt: NOW },
      responses: [], attachments: [], plans: [], children, injection: null,
    });
    const child = { prompt: body(P2, 'Child review').prompt, responses: [], toolCallCount: 0, childCount: 1, body: body(P2, 'Child review') };
    const grandchild = { prompt: body(P3, 'Nested review').prompt, responses: [], toolCallCount: 0, childCount: 0, body: body(P3, 'Nested review') };
    const { requested } = server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn()]),
      [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json(body(P1, 'Parent review', [child])),
      [`/api/projects/x/sessions/s1/turns/${P2}?collection=children`]: () => page([grandchild]),
    }));
    mount('/p/x/sessions/s1');
    const row = await screen.findByTestId(`turn-${P2}`);
    expect(requested.filter(path => path.includes('/turns/'))).toEqual([`/api/projects/x/sessions/s1/turns/${P1}`]);
    fireEvent.click(within(row).getByRole('button', { name: 'Show child prompts (1)' }));
    expect(await within(row).findByText('Nested review')).toBeTruthy();
    expect(requested.filter(path => path.includes('/turns/'))).toEqual([
      `/api/projects/x/sessions/s1/turns/${P1}`, `/api/projects/x/sessions/s1/turns/${P2}?collection=children`,
    ]);
  });

  it('shows an imported Cursor session duration as not recorded', async () => {
    server(routes({
      '/api/projects/x/sessions/s1': () => detail({ agent: 'cursor', endedAt: NOW }, { metrics: { tools: [], tokens: null, durationMs: null } }),
    }));
    mount('/p/x/sessions/s1?about=1');
    expect(await screen.findByText('Not recorded')).toBeTruthy();
  });

  it('shows no reply time when none is recorded, and uses days for recorded session endpoints', async () => {
    server(routes({
      '/api/projects/x/sessions/s1': () => detail({ agent: 'cursor', endedAt: NOW }, { metrics: { tools: [], tokens: null, durationMs: 2 * 86400000 } }),
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn()]),
      [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({
        prompt: { promptId: P1, origin: 'user', promptKind: null, parentPromptId: null, threadLabel: null, text: 'A Cursor prompt', blobKey: null, createdAt: NOW },
        responses: [], attachments: [], plans: [], children: [], injection: null,
        metrics: { tools: [], tokens: null, durationMs: null },
      }),
    }));
    mount('/p/x/sessions/s1?about=1');
    expect(await screen.findByText('2d 0h')).toBeTruthy();
    expect(await screen.findByText('A Cursor prompt')).toBeTruthy();
    expect(document.querySelector('[data-testid^="turn-"]')!.textContent).not.toContain('Reply time');
  });
});

describe('prompt display follows harness formats', () => {
  it.each([
    ['claude-code', '<command-name>/fork</command-name><command-message>fork</command-message><local-command-stdout>done</local-command-stdout><system-reminder>guidance</system-reminder>', '/fork'],
    ['codex', '<subagent_notification id="a">done</subagent_notification><environment_context>cwd</environment_context>', 'Sub-agent notification'],
    ['cursor', '<timestamp>now</timestamp><user_query>fix the bug</user_query><attached_files>file</attached_files>', 'fix the bug'],
    ['opencode', 'Keep <b>my markup</b>', 'Keep <b>my markup</b>'],
  ])('%s markup', (agent, input, expected) => {
    expect(displayPrompt(input, agent)).toBe(expected);
    expect(displayPrompt('<b>user HTML</b>', agent)).toBe('<b>user HTML</b>');
    if (agent !== 'cursor') expect(displayPrompt('Keep `<system-reminder>literal</system-reminder>`', agent)).toBe('Keep `<system-reminder>literal</system-reminder>`');
  });
});

describe('stored prompt display regressions', () => {
  it('preserves Codex request markers already processed at capture', () => {
    const text = 'Review this: the desktop app adds "## My request for Codex:\n" before my text. Why?';
    expect(displayPrompt(text, 'codex')).toBe(text);
  });
  it.each([
    ['claude-code', '<subagent_notification>keep</subagent_notification>'],
    ['codex', '<system-reminder>keep</system-reminder>'],
    ['cursor', '<skill>keep</skill>'],
    ['opencode', '<skill>keep</skill>'],
    ['unknown', '<system-reminder>keep</system-reminder>'],
  ])('preserves foreign tags for %s', (agent, text) => {
    expect(displayPrompt(text, agent === 'unknown' ? null : agent)).toBe(text);
  });
  it('preserves personal mentions after a leading envelope', () => {
    expect(displayPrompt('<system-reminder>context</system-reminder>Why name <skill> and <task-notification>?', 'claude-code'))
      .toContain('Why name <skill> and <task-notification>?');
  });
  it('does not discard stored Cursor snake_case text', () => {
    expect(displayPrompt('<my_notes>keep this</my_notes>', 'cursor')).toBe('<my_notes>keep this</my_notes>');
  });
});

describe('leading envelope ownership', () => {
  it.each(['claude-code', 'cursor'])('%s keeps paste follow-up text in labels', agent => {
    expect(displayPrompt('<pasted_content id="a">stack trace</pasted_content> Summarise this', agent)).toBe('Summarise this');
    expect(displayPrompt('<pasted_content id="a">Summarise this', agent)).toBe('Summarise this');
  });
  it('keeps unclosed personal markup out of harness chrome', () => {
    const text = '<skill> handling is broken in the parser, please fix it';
    expect(promptDisplay(text, 'claude-code')).toEqual({ text, envelopes: [] });
    expect(displayPrompt(text, 'opencode')).toBe(text);
    expect(promptDisplay('<system-reminder>please fix this', 'claude-code').envelopes).toEqual([]);
  });
  it('keeps command arguments as person text and omits empty chrome', () => {
    const text = '<command-name>/review</command-name><command-args>the parser</command-args>';
    expect(displayPrompt(text, 'claude-code')).toBe('/review the parser');
    expect(promptDisplay(text, 'claude-code')).toEqual({ text: 'the parser', envelopes: [{ label: 'Ran /review', text: '', inlineText: '/review' }] });
    expect(promptDisplay('<command-name>/fork</command-name><command-args></command-args>', 'claude-code')).toEqual({ text: '', envelopes: [{ label: 'Ran /fork', text: '', inlineText: '/fork' }] });
  });
});

for (const agent of ['codex', 'cursor'] as const) it(`renders ${agent} evidence from the published session response`, async () => {
  const fixture = sqliteEnv();
  try {
    const message = (payload: unknown) => ({ type: 'response_item', timestamp: new Date(NOW).toISOString(), payload });
    const records = agent === 'codex' ? [
      { type: 'event_msg', timestamp: new Date(NOW).toISOString(), payload: { type: 'task_started', turn_id: 'task' } },
      message({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check the published evidence' }] }),
      message({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<user_shell_command>pwd</user_shell_command>' }] }),
      message({ type: 'custom_tool_call', call_id: 'commands', name: 'exec', input: '' }),
      ...['false', 'pwd', 'ls'].map((command, i) => ({ type: 'event_msg', timestamp: new Date(NOW).toISOString(),
        payload: { type: 'item_completed', turn_id: 'task', item: { type: 'CommandExecution', id: `command-${i}`, command, exit_code: i === 0 ? 1 : 0 } } })),
      message({ type: 'custom_tool_call_output', call_id: 'commands', output: 'Script completed' }),
      message({ type: 'custom_tool_call', call_id: 'patch', name: 'exec', input: '' }),
      { type: 'event_msg', timestamp: new Date(NOW).toISOString(), payload: { type: 'item_completed', turn_id: 'task',
        item: { type: 'FileChange', id: 'change', changes: { 'evidence.txt': { type: 'add', content: 'evidence' } } } } },
      message({ type: 'custom_tool_call_output', call_id: 'patch', output: 'Success' }),
    ] : [{ role: 'user', message: { content: [{ type: 'text', text: '<user_query>Check the published evidence</user_query>' }] } }];
    const env = await captureDocumentTranscript(fixture.db, fixture.bucket, 'published', `tx_${'9'.repeat(32)}`, records.map(row => JSON.stringify(row)).join('\n') + '\n', NOW, 0, agent, 'proj_1');
    await publishDocuments(env, NOW + HOUR, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
    const response = await worker.fetch(await asOwner(fixture.db, '/api/projects/proj_1/sessions/published'), { ...fixture.env, ...OWNER_ENV });
    expect(response.status).toBe(200);
    const answer = await response.json();
    const turnResponse = await worker.fetch(await asOwner(fixture.db, '/api/projects/proj_1/sessions/published/turns?origins=user'), { ...fixture.env, ...OWNER_ENV });
    const turnPage = await turnResponse.json() as { rows: { promptId: string }[] };
    const first = turnPage.rows[0];
    const body = first === undefined ? null : await (await worker.fetch(await asOwner(fixture.db, `/api/projects/proj_1/sessions/published/turns/${first.promptId}`), { ...fixture.env, ...OWNER_ENV })).json();
    if (agent === 'codex') {
      const { token } = await issueMemberToken(fixture.db, { memberId: 'mem_machine_1', machineId: 'machine' }, NOW);
      const mcp = await worker.fetch(memberPost(token, { jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'myco_sessions', arguments: { op: 'get', project: 'proj_1', id: 'published' } } }, '/mcp'), fixture.env);
      expect(await mcp.json()).toMatchObject({ result: { structuredContent: { result: { tool_count: 4 } } } });
    }
    server(base({
      '/api/projects': () => Response.json({ projects: [{ ...PROJECTS.projects[0], projectId: 'proj_1', name: 'Published project' }] }),
      '/api/projects/proj_1/sessions/published': () => Response.json(answer),
      '/api/projects/proj_1/sessions/published/turns': () => Response.json(turnPage),
      ...(first === undefined ? {} : { [`/api/projects/proj_1/sessions/published/turns/${first.promptId}`]: () => Response.json(body) }),
    }));
    mount('/p/proj_1/sessions/published');
    expect(await screen.findByRole('heading', { level: 1, name: /Check the published evidence/ })).toBeTruthy();
    const header = document.querySelector('[data-session-counts]')!;
    expect(header.textContent).toContain(agent === 'codex' ? 'At least 1 file edited' : 'Cursor does not report file edits');
    if (agent === 'cursor') expect(header.textContent).toContain('Cursor does not report tool calls');
    else {
      expect(await screen.findByText('pwd', { exact: true })).toBeTruthy();
      expect(screen.queryByText('Steered while it ran')).toBeNull();
      expect(header.textContent).toContain('4 tool calls');
      expect(within(header).getByRole('button', { name: '1 tool call failed' })).toBeTruthy();
      expect(screen.getByTestId('tool-counts').textContent).toBe('4 calls · 1 failed · exec_command 3 · apply_patch 1');
    }
    fireEvent.click(screen.getByRole('button', { name: 'About this session' }));
    const about = await screen.findByRole('dialog', { name: 'About this session' });
    expect(about.textContent).toContain(agent === 'codex' ? 'At least 1 file edited' : 'Cursor does not report file edits');
    if (agent === 'codex') {
      expect(about.textContent).toContain('exec_command × 3 · apply_patch × 1');
      fireEvent.click(within(about).getByRole('button', { name: 'Technical details' }));
      expect(within(about).getByText('2 script calls ran tool calls in this session')).toBeTruthy();
      expect(within(about).getByText(/4 tool calls ran inside another call/)).toBeTruthy();
    }
  } finally { fixture.sqlite.close(); }
});

it('keeps incomplete evidence invisible and unwraps an invoked turn envelope once', async () => {
  const answer = await detail({}, { personTurns: 0, nestedToolCalls: 1, toolEvidenceReady: false }).json();
  answer.visibility.nestedToolCalls = 'not_visible';
  server(base({
    '/api/projects/x/sessions/s1': () => Response.json(answer),
    '/api/projects/x/sessions/s1/turns': () => page([turn({ origin: 'agent_dispatch' })]),
    [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({
      prompt: { promptId: P1, origin: 'agent_dispatch', text: '<a>nested</a>', envelope: { name: 'relay', attributes: 'from="worker-2"' }, blobKey: null, parentPromptId: null, createdAt: NOW - 3000 },
      card: null, responses: [], plans: [], attachments: [], children: [], injection: null, answers: [], metrics: { tools: [], durationMs: null, tokens: null },
      tools: { complete: true, evidenceReady: false, total: 1, nested: 1, failed: 0, byTool: [{ toolName: 'exec', count: 1 }], failures: [], files: [], filesNamed: 0, myco: [] },
    }),
  }));
  mount('/p/x/sessions/s1');
  const opened = await screen.findByTestId(`turn-${P1}`);
  expect(await within(opened).findByText('<a>nested</a>', { exact: true })).toBeTruthy();
  expect(within(opened).getByText('From worker-2')).toBeTruthy();
  expect(within(opened).getByText('Another agent')).toBeTruthy();
  expect(document.querySelector('[data-session-counts]')!.textContent).toContain('0 from you');
  expect(within(opened).getByText('Nested calls were not recorded for this stored turn.')).toBeTruthy();
  expect(document.querySelector('[data-session-counts]')!.textContent).not.toContain('1 nested call');
  expect(screen.getByRole('button', { name: /tool calls did not succeed/ })).toBeTruthy();
});
