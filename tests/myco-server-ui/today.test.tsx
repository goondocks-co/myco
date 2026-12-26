/**
 * Today: the day's sessions and Myco's work on one timeline, "Needs you" for an
 * admin, and capture.
 *
 * The clock is held at a fixed afternoon so every instant below sits on the
 * day it names, whatever the machine's own time.
 */
import { serverUpdate } from '../helpers/server-update';
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { forgetProject } from '../../packages/myco-server/ui/src/lib/project-memory';
import { dayParam, dayWindow } from '../../packages/myco-server/ui/src/hooks/use-today';
import { buildTimeline, ledeCounts, sporesWritten } from '../../packages/myco-server/ui/src/features/today/timeline';
import { attentionWords, machineNames, repositoryWords, workHeadline, workPlace } from '../../packages/myco-server/ui/src/features/today/words';
import { ranOn } from '../../packages/myco-server/ui/src/features/work/words';
import { cleanSessionText, sessionHeading, sessionHeadingText } from '../../packages/myco-server/ui/src/lib/session-text';
import { memberDisplayName, memberLabel } from '../../packages/myco-server/ui/src/lib/member-name';
import type {
  AttentionAnswer, AttentionItem, CaptureRow, TodaySession, TodaySpore, UncapturedGroup, UncapturedRemoteless, UncapturedRootItem, WorkAnswer, WorkRun,
} from '../../packages/myco-server/ui/src/features/today/wire';
import { RAW_ID } from '../helpers/raw-ids';

// jsdom lays nothing out, so it has no scrollIntoView; Radix's select calls it as it opens.
(window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Tuesday, September 29 2026, 16:00 local. */
const NOW = new Date(2026, 8, 29, 16, 0, 0).getTime();
const DAY_START = new Date(2026, 8, 29).getTime();
const YESTERDAY = '2026-09-28';

/** The raw ids a reader must never see, as the screens check defines them, plus a session's UUID. */

const ADMIN = { sub: '1', login: 'ada', member: { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin' as const } };
const MEMBER = { sub: '2', login: 'lin', member: { id: 'mem_Hn5pC0dJfA9sEu', label: 'Lin', role: 'member' as const } };

const P_MYCO = 'proj_6d79636f3a3e1c0b8a2f4e7d9c150a11';
const P_ATLAS = 'proj_a71a5c0e2b9d4f8e6c3a1b7d5e9f0c22';
const P_GONE = 'proj_ffffffffffffffffffffffffffffffff';
const project = (projectId: string, name: string) => ({ projectId, name, createdAt: 0, sessionCount: 3, lastActivityAt: NOW - MINUTE, archivedAt: null, archivedBy: null });
const PROJECTS = [project(P_MYCO, 'Myco'), project(P_ATLAS, 'Atlas web')];

/** The server's default idle close: a row with no end is live this long past its last receipt, as the server sends it. */
const IDLE_CLOSE = 120 * MINUTE;
const session = (over: Partial<TodaySession> & Pick<TodaySession, 'sessionId' | 'projectId'>): TodaySession & Record<string, unknown> => liveAsServed({
  agent: 'claude-code', startedAt: NOW - HOUR, firstReceivedAt: NOW - HOUR, lastReceivedAt: NOW - 30 * MINUTE, endedAt: NOW - 30 * MINUTE,
  memberId: ADMIN.member.id, memberLabel: 'Ada', runtimeLabel: 'Ada’s studio Mac', title: null, summary: null, label: 'A session',
  promptCount: 3, toolCallCount: 0, activityBuckets: [], machineId: 'studio', createdByTokenId: 'mt_abcdefgh', branch: 'main',
  endedBy: null, endedByLabel: null, originPath: null, startedBy: null, continues: null, parentReason: null, runtimeKind: 'cli', titledAt: null,
  ...over,
});
const liveAsServed = <T extends { endedAt: number | null; lastReceivedAt: number }>(row: T) => ({ liveUntil: row.endedAt === null ? row.lastReceivedAt + IDLE_CLOSE : null, lastActiveAt: row.lastReceivedAt, ...row });

const SESSIONS = [
  session({ sessionId: '0b6f0f55-8a36-5d0e-9c1b-6b1d0d3f2a11', projectId: P_MYCO, label: 'Canopy parity verified', summary: 'Ran the parity suite on both targets.', startedAt: NOW - 42 * MINUTE, firstReceivedAt: NOW - 42 * MINUTE, lastReceivedAt: NOW - MINUTE, endedAt: null, promptCount: 317 }),
  session({ sessionId: '1c7a1a66-9b47-5e1f-8d2c-7c2e1e4a3b22', projectId: P_ATLAS, title: 'Checkout errors rewritten', label: 'Checkout errors rewritten', startedAt: NOW - 5 * HOUR, agent: 'cursor', runtimeLabel: null, memberLabel: 'Lin', memberId: MEMBER.member.id, promptCount: 1 }),
  session({ sessionId: '2d8b2b77-ac58-5f20-9e3d-8d3f2f5b4c33', projectId: P_MYCO, label: '2d8b2b77-ac58-5f20-9e3d-8d3f2f5b4c33', startedAt: NOW - 9 * HOUR, agent: 'pi', runtimeLabel: null, memberId: 'mem_harness', memberLabel: 'mem_harness' }),
  session({ sessionId: '3e9c3c88-bd69-5031-af4e-9e4a3a6c5d44', projectId: P_GONE, title: 'A session in a project this viewer has no name for', label: 'A session in a project this viewer has no name for', startedAt: NOW - 10 * HOUR }),
];

const run = (over: Partial<WorkRun> & Pick<WorkRun, 'id' | 'kind' | 'task'>): WorkRun => ({
  dryRun: false, requested: null, queuedAt: null, startedAt: null, completedAt: null,
  identity: { status: 'not_recorded' }, costProvenance: null, harness: null, model: null, provider: null,
  projectId: P_MYCO, status: 'completed', result: 'produced', at: NOW - HOUR, outcome: { spores: 0, sessions: 0, maps: 0 },
  sessionId: null, failure: null, tokens: 1000, costUsd: 0.1, ...over,
});

const RUNS: WorkRun[] = [
  run({ id: 'run_4f1c9a2e7b', kind: 'learn', task: 'extract-curate', status: 'failed', result: 'failed_with_output', at: NOW - 2 * HOUR, outcome: { spores: 2, sessions: 3, maps: 0 }, failure: { cause: 'the run exceeded its turn budget', source: 'report' } }),
  run({ id: 'run_e0a4d2b917', kind: 'learn', task: 'extract-curate', at: NOW - 7 * HOUR, outcome: { spores: 5, sessions: 4, maps: 0 } }),
  run({ id: 'run_c19f7a0e55', kind: 'map', task: 'canopy-map', status: 'failed', result: 'failed', at: NOW - 8 * HOUR, failure: { cause: 'repo.sha256 is absent from the checkout', source: 'report' } }),
  run({ id: 'run_t1aaaaaaaa', kind: 'title', task: 'title-summary', at: NOW - 3 * HOUR, sessionId: '1c7a1a66-9b47-5e1f-8d2c-7c2e1e4a3b22', projectId: P_ATLAS, outcome: { spores: 0, sessions: 1, maps: 0 } }),
  run({ id: 'run_t2bbbbbbbb', kind: 'title', task: 'title-summary', at: NOW - 3 * HOUR - MINUTE, sessionId: null, projectId: P_ATLAS, outcome: { spores: 0, sessions: 1, maps: 0 } }),
];

const spore = (id: string, author: string, type: string, line: string, at: number): TodaySpore & Record<string, unknown> => ({
  projectId: P_MYCO, id, observationType: type, status: 'active', content: `${line}\n\nMore.`, agentLine: line, author, createdAt: at,
  agentId: 'myco-agent', sessionId: null, promptId: null, context: null, importance: 5, filePath: null, tags: null, contentHash: null,
  properties: null, provenanceKind: null, provenanceRef: null, updatedAt: null, embedded: 0,
});

const SPORES = [
  spore('sp_a', 'run_4f1c9a2e7b', 'gotcha', 'Hosted and self-hosted order ties differently; sort by path too.', NOW - 2 * HOUR),
  spore('sp_b', 'run_4f1c9a2e7b', 'bug_fix', 'A test reserving a fixed port races the ephemeral fallback.', NOW - 2 * HOUR + 1),
  spore('sp_c', 'run_e0a4d2b917', 'decision', 'Myco’s work shows outcomes per task.', NOW - 7 * HOUR),
  spore('sp_d', 'run_e0a4d2b917', 'pattern', 'Every list takes its search from one filter bar.', NOW - 7 * HOUR + 1),
  spore('sp_e', 'run_e0a4d2b917', 'wisdom', 'Measure first paint on a phone profile.', NOW - 7 * HOUR + 2),
  spore('sp_f', 'run_e0a4d2b917', 'discovery', 'The close report scans every entry.', NOW - 7 * HOUR + 3),
  spore('sp_g', 'mem_q3Vb8xRk2LmT7wYz', 'decision', 'A spore an agent saved during a session.', NOW - 6 * HOUR),
];

const WORK: WorkAnswer = {
  window: { since: DAY_START, until: DAY_START + 24 * HOUR },
  state: 'ready',
  summary: [],
  timeline: RUNS,
  hasMore: false,
  cursor: null,
  maps: [],
  upkeep: { task: 'embedding-reconcile', lastSuccessAt: NOW - 80 * MINUTE, failedInWindow: 1, unrecovered: null },
};

const ATTENTION: AttentionAnswer = {
  items: [
    { kind: 'backup_overdue', tone: 'warn', lastBackupAt: NOW - 28 * 24 * HOUR, intervalHours: 24 },
    { kind: 'outcome_failed', tone: 'bad', projectId: P_MYCO, outcome: 'map', task: 'canopy-map', failures: 3, since: NOW - 8 * HOUR, latestAt: NOW - 8 * HOUR, runId: 'run_c19f7a0e55', reason: 'The agent reported an error and stopped.', retrying: false },
    { kind: 'access_key_expiring', tone: 'warn', grantId: 'eg_1', projectId: P_GONE, label: null, expiresAt: NOW + 3 * 24 * HOUR },
  ],
  unavailable: [],
  storage: null,
};

/** A repository a member's machine is not capturing yet. */
const repository = (over: Partial<UncapturedRootItem> = {}): UncapturedRootItem => ({
  machineId: 'mt_studio_machine', machineName: 'Ada’s studio Mac', member: { id: ADMIN.member.id, label: 'Ada' }, rootKey: 'a1b2c3d4e5f60718',
  label: 'widget', remote: 'github.com/acme/widget', reason: 'outside_folders', misses: 3, held: 'held', firstSeenAt: NOW - 2 * 24 * HOUR, lastSeenAt: NOW - 2 * HOUR, groups: [], within: null, place: null,
  ...over,
});
/** What `GET /api/uncaptured` answers while only these wait, none in a folder asked about as one. */
const waitingOn = (items: UncapturedRootItem[] = []) => ({ items, groups: [] as UncapturedGroup[], remoteless: [] as UncapturedRemoteless[], waiting: { repositories: items.length, losing: items.filter((item) => item.held !== 'held').length } });
/** Three folders of Ada's with no git remote, asked about as one, and the folder that holds them. */
const CLAUDE: UncapturedGroup = { machineId: 'mt_studio_machine', machineName: 'Ada’s studio Mac', folder: { key: 'f01de5', name: 'claude' }, within: null, rootKey: 'e1', repositories: 3, losing: 0, withoutRemote: 3 };
const REMOTELESS: UncapturedRemoteless = { machineId: 'mt_studio_machine', machineName: 'Ada’s studio Mac', rootKey: 'e1', repositories: 3, losing: 0 };
const IN_CLAUDE = ['s1', 's2', 's3'].map((label, index) => repository({ label, remote: null, reason: 'no_remote', place: 'work/claude', rootKey: `e${index + 1}`, groups: [CLAUDE.folder.key], within: label === 's1' ? 'claude' : null }));

/** Capture as Ada reads it: her own machine by its name, and Lin's, whose name is served to Lin alone, as Lin's. */
const CAPTURE: CaptureRow[] = [
  { machineId: 'mt_studio_machine', machineName: 'Ada’s studio Mac', member: { id: ADMIN.member.id, label: 'Ada' }, agent: 'claude-code', lastEventAt: NOW - MINUTE, projectId: P_MYCO },
  { machineId: 'mt_studio_machine', machineName: 'Ada’s studio Mac', member: { id: ADMIN.member.id, label: 'Ada' }, agent: 'codex', lastEventAt: NOW - 4 * HOUR, projectId: P_MYCO },
  { machineId: 'mt_buildbox_mach', machineName: null, member: { id: MEMBER.member.id, label: 'Lin' }, agent: 'cursor', lastEventAt: NOW - 17 * HOUR, projectId: P_ATLAS },
];

type Routes = Record<string, (url: URL, init?: RequestInit) => Response>;

const originalFetch = globalThis.fetch;
const originalMatchMedia = window.matchMedia;
let client: QueryClient;

beforeEach(() => { setSystemTime(new Date(NOW)); });
afterEach(() => {
  cleanup();
  client?.clear();
  globalThis.fetch = originalFetch;
  window.matchMedia = originalMatchMedia;
  setSystemTime();
  forgetProject();
});

/** Answers by path from `routes`, else 404, and records every URL asked. */
function server(routes: Routes): URL[] {
  const asked: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    asked.push(url);
    return routes[url.pathname]?.(url, init) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return asked;
}

const day = (over: Partial<Record<'sessions' | 'spores' | 'work' | 'attention' | 'status' | 'uncaptured', unknown>> = {}, who: unknown = ADMIN): Routes => ({
  '/auth/me': () => Response.json(dashboardMe(who)),
  '/api/setup': () => Response.json({ scope: 'deployment', complete: true, completedAt: 1 }),
  '/api/projects': () => Response.json({ projects: PROJECTS }),
  '/api/sessions': () => Response.json(over.sessions ?? { rows: SESSIONS, cursor: null }),
  '/api/spores': () => Response.json(over.spores ?? { spores: SPORES, total: SPORES.length, maxPage: 200 }),
  '/api/work': () => Response.json(over.work ?? WORK),
  '/api/attention': () => Response.json(over.attention ?? ATTENTION),
  '/api/uncaptured': () => Response.json({ ...waitingOn((over.uncaptured as { items?: UncapturedRootItem[] } | undefined)?.items), ...over.uncaptured as object }),
  '/api/status': () => Response.json(over.status ?? { capture: CAPTURE, unavailable: [], projects: [], workers: { available: true, workersBusy: 0, runsQueued: 0, recentWithinMs: 0, fleet: [] } }),
  '/api/maintenance': () => Response.json({ checks: [] }),
  '/api/server/update': () => Response.json(serverUpdate(NOW)),
  '/api/recovery/exports': () => Response.json({ supported: false, reason: 'no producer here', schedule: { unreadable: 'not read' } }),
});

/** The first element `selector` matches, once one is rendered. */
function present(selector: string): Promise<HTMLElement> {
  return waitFor(() => {
    const element = document.querySelector<HTMLElement>(selector);
    if (element === null) throw new Error(`nothing matches ${selector} yet`);
    return element;
  });
}

function Location() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function mount(path: string) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <AppearanceProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <App />
          <Location />
        </MemoryRouter>
      </QueryClientProvider>
    </AppearanceProvider>,
  );
}

function screenWidth(width: number): void {
  window.matchMedia = ((query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    const min = /min-width:\s*(\d+)px/.exec(query);
    const matches = (max === null || width <= Number(max[1])) && (min === null || width >= Number(min[1]));
    return { matches, media: query, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false };
  }) as typeof window.matchMedia;
}

const timeline = async () => screen.findByRole('list', { name: 'What happened' });
const items = (list: HTMLElement) => [...list.querySelectorAll<HTMLElement>(':scope > li')];
const lede = () => document.querySelector('[data-lede]')!.textContent!;

describe('Today', () => {
  it('explains why work is missing while history builds', async () => {
    server(day({ sessions: { rows: [], cursor: null }, work: { ...WORK, state: 'building', summary: null, timeline: [] } }));
    mount('/');
    const timeline = await screen.findByRole('region', { name: 'Timeline' });
    expect(await within(timeline).findByText(/Myco is still measuring its past work/)).toBeTruthy();
    expect(within(timeline).queryByText('Nothing today')).toBeNull();
  });

  it('keeps a fresh dashboard on Today with Get started first in the rail', async () => {
    server({ ...day({ sessions: { rows: [], cursor: null }, spores: { spores: [], total: 0 }, work: { ...WORK, timeline: [], summary: [] } }),
      '/api/projects': () => Response.json({ projects: [] }),
      '/api/setup': () => Response.json({ scope: 'deployment', complete: false, steps: [{ id: 'machine', done: false }, { id: 'runner', done: false }], viewerIsOwner: true, repositoriesConnected: 0, queuedWithoutRunner: false }),
    });
    mount('/');
    const card = await present('[data-get-started]');
    await waitFor(() => expect(card.querySelector('[data-setup-item="machine"]')?.getAttribute('data-state')).toBe('next'));
    expect(screen.getByTestId('location').textContent).toBe('/');
    expect(card.parentElement?.firstElementChild).toBe(card);
  });

  it('lands on / and merges the day\'s sessions with Myco\'s work, live first and then newest first', async () => {
    screenWidth(1280);
    const asked = server(day());
    mount('/');
    const list = await timeline();
    await waitFor(() => expect(items(list).length).toBe(8));
    const rows = items(list).map((li) => `${li.querySelector('time')!.textContent} ${li.textContent!.slice(li.querySelector('time')!.textContent!.length)}`);
    expect(rows.map((row) => row.split(' ')[0])).toEqual(['now', '14:00', '13:00', '11:00', '09:00', '08:00', '07:00', '06:00']);
    expect(rows[0]).toContain('Live');
    expect(rows[0]).toContain('Canopy parity verified');
    expect(rows[1]).toContain('Myco learned 2 spores from 3 sessions');
    expect(rows[2]).toContain('Myco titled and summarized 2 sessions');
    expect(rows[3]).toContain('Checkout errors rewritten');
    expect(rows[4]).toContain('Myco learned 5 spores from 4 sessions');
    expect(rows[5]).toContain('Myco couldn’t update the code map');
    // The heading is the day, and every read covers exactly it.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Tuesday, September 29');
    const work = asked.find((url) => url.pathname === '/api/work')!;
    expect([work.searchParams.get('since'), work.searchParams.get('until')]).toEqual([String(DAY_START), String(DAY_START + 24 * HOUR)]);
    for (const path of ['/api/sessions', '/api/spores']) {
      const read = asked.find((url) => url.pathname === path)!;
      expect([path, read.searchParams.get('since'), read.searchParams.get('until')]).toEqual([path, String(DAY_START), String(DAY_START + 24 * HOUR)]);
    }
    // The day's sessions are those active on it, whenever they started.
    expect(asked.find((url) => url.pathname === '/api/sessions')!.searchParams.get('window')).toBe('activity');
    // Each <time> carries the instant it names.
    expect(items(list)[1]!.querySelector('time')!.getAttribute('dateTime')).toBe(new Date(NOW - 2 * HOUR).toISOString());
    // Myco's items lead with the outcome and name the project after it; sessions lead with the project.
    expect(items(list)[1]!.querySelector('div > div')!.textContent).toBe('Myco learned 2 spores from 3 sessions·in Myco');
    expect(items(list)[3]!.querySelector('div > div')!.textContent!.startsWith('Atlas web')).toBe(true);
    expect(asked.some((url) => url.searchParams.has('project'))).toBe(false);
  });

  it('lists a session started yesterday and live now on today, says since when, and counts it in the lede', async () => {
    const overnight = session({ sessionId: '4fad4d99-ce7a-5142-b05f-af5b4b7d6e55', projectId: P_ATLAS, title: 'Overnight migration', label: 'Overnight migration', startedAt: DAY_START - 2 * HOUR - 20 * MINUTE, firstReceivedAt: DAY_START - 2 * HOUR - 20 * MINUTE, lastReceivedAt: NOW - 2 * MINUTE, endedAt: null });
    const endedToday = session({ sessionId: '5abe5eaa-df8b-5253-a16a-b06c5c8e7f66', projectId: P_MYCO, title: 'Late-night refactor', label: 'Late-night refactor', startedAt: DAY_START - HOUR, firstReceivedAt: DAY_START - HOUR, lastReceivedAt: DAY_START + HOUR, endedAt: DAY_START + HOUR, activeFrom: DAY_START + 30 * MINUTE });
    // An open session last heard from yesterday is not live, and was not active today.
    const idle = session({ sessionId: '6bcf6fbb-e09c-5364-b27d-c17d6d9f8077', projectId: P_MYCO, title: 'Left open last week', label: 'Left open last week', startedAt: DAY_START - 5 * 24 * HOUR, firstReceivedAt: DAY_START - 5 * 24 * HOUR, lastReceivedAt: DAY_START - 3 * HOUR, endedAt: null });
    // Open (no end recorded) and heard from this morning, but not for two hours: open is not live.
    const openQuiet = session({ sessionId: '7cd070cc-f1ad-5475-c38e-d28e7eaf9188', projectId: P_MYCO, title: 'Open but quiet', label: 'Open but quiet', startedAt: NOW - 4 * HOUR, firstReceivedAt: NOW - 4 * HOUR, lastReceivedAt: NOW - 2 * HOUR, endedAt: null });
    server(day({ sessions: { rows: [SESSIONS[1], overnight, endedToday, idle, openQuiet], cursor: null } }));
    mount('/');
    const list = await screen.findByRole('list', { name: 'What happened' });
    await waitFor(() => expect(within(list).getByText('Overnight migration')).toBeTruthy());
    const live = within(list).getByText('Overnight migration').closest('li')!;
    expect(live.getAttribute('data-timeline-item')).toBe('live');
    expect(live.querySelector('[data-started-earlier]')!.textContent).toBe('since yesterday 21:40');
    const ended = within(list).getByText('Late-night refactor').closest('li')!;
    expect(ended.querySelector('time')!.textContent).toBe('00:30');
    expect(ended.querySelector('[data-started-earlier]')!.textContent).toBe('since yesterday 23:00');
    expect(within(list).queryByText('Left open last week')).toBeNull();
    expect(within(list).getByText('Open but quiet').closest('li')!.getAttribute('data-timeline-item')).toBe('plain');
    expect(list.querySelectorAll('[data-timeline-item="live"]')).toHaveLength(1);
    expect(screen.getByText(/An agent is working/)).toBeTruthy();
    expect(document.querySelector('[data-lede]')!.textContent).toContain('4 sessions');
  });

  it('carries a learning run\'s spores inline, the rest as "and N more", and never the spores agents saved themselves', async () => {
    server(day());
    mount('/');
    const list = await timeline();
    const learned = within(list).getByText('Myco learned 5 spores from 4 sessions').closest('li')!;
    const lines = within(learned).getByRole('list', { name: 'Spores it wrote' });
    expect(within(lines).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'DecisionMyco’s work shows outcomes per task.',
      'PatternEvery list takes its search from one filter bar.',
      'WisdomMeasure first paint on a phone profile.',
      'and 2 more',
    ]);
    expect(within(list).queryByText('A spore an agent saved during a session.')).toBeNull();
    const titled = within(list).getByText('Myco titled and summarized 2 sessions').closest('li')!;
    expect(within(titled).getByRole('link', { name: 'Checkout errors rewritten' }).getAttribute('href')).toBe(`/p/${P_ATLAS}/sessions/1c7a1a66-9b47-5e1f-8d2c-7c2e1e4a3b22`);
    expect(within(titled).getByText('and 1 more')).toBeTruthy();
  });

  it('writes each failure beside its outcome, with the cause and what to do', async () => {
    server(day());
    mount('/');
    const list = await timeline();
    const map = within(list).getByText('Myco couldn’t update the code map').closest('li')!;
    expect(map.getAttribute('data-timeline-item')).toBe('bad');
    expect(map.textContent).toContain('Why: repo.sha256 is absent from the checkout.');
    expect(map.textContent).toContain('Open the run to see where it stopped.');
    expect(map.textContent!.match(/previous map is kept/g) ?? []).toHaveLength(0);
    expect(within(map).getByRole('link', { name: 'Open the run →' }).getAttribute('href')).toBe(`/p/${P_MYCO}/work/runs/run_c19f7a0e55`);
    const kept = within(list).getByText('Myco learned 2 spores from 3 sessions').closest('li')!;
    expect(kept.textContent).toContain('Stopped early: the run exceeded its turn budget.');
    expect(kept.textContent).toContain('What it saved is kept, so there’s nothing to do.');
  });

  it('counts the lede off the list it heads', async () => {
    server(day());
    mount('/');
    const list = await timeline();
    await waitFor(() => expect(document.querySelector('[data-lede]')).not.toBeNull());
    const sessionItems = items(list).filter((li) => li.querySelector('a')?.getAttribute('href')?.includes('/sessions/') && !li.textContent!.includes('Myco titled'));
    expect(lede()).toContain(`${sessionItems.length} sessions`);
    const learnedCounts = items(list).map((li) => /Myco learned (\d+) spores/.exec(li.textContent!)?.[1]).filter((n): n is string => n !== undefined).map(Number);
    expect(lede()).toContain(`Myco learned ${learnedCounts.reduce((a, b) => a + b, 0)} spores`);
    // Myco is named once: the spores' project is the one the live agent is in.
    expect(lede()).toBe('An agent is working in Myco right now. Today your agents ran 4 sessions in 3 projects, and Myco learned 7 spores.');
  });

  it('holds the lede to the timeline for any mix of entries', () => {
    const window = { start: DAY_START, end: DAY_START + 24 * HOUR };
    const entries = buildTimeline({ sessions: SESSIONS, runs: RUNS, spores: SPORES, window, now: NOW });
    const counts = ledeCounts(entries);
    expect(counts.sessions).toBe(entries.filter((e) => e.type === 'session').length);
    expect(counts.spores).toBe(entries.reduce((sum, e) => sum + (e.type === 'work' && (e.kind === 'learn' || e.kind === 'seed') ? e.runs.reduce((s, r) => s + (r.result === 'failed' ? 0 : r.outcome.spores), 0) : 0), 0));
    expect(counts.work).toBe(entries.filter((e) => e.type === 'work').length);
    // A run outside the day never reaches the list, so it never reaches the count.
    const outside = buildTimeline({ sessions: [], runs: [run({ id: 'run_yesterday1', kind: 'learn', task: 'extract-curate', at: DAY_START - 1, outcome: { spores: 9, sessions: 1, maps: 0 } })], spores: [], window, now: NOW });
    expect([outside.length, ledeCounts(outside).spores]).toEqual([0, 0]);
  });

  it('shows no raw id anywhere: unknown projects, Myco\'s own account, unnamed machines and untitled sessions all read in words', async () => {
    screenWidth(1280);
    server(day());
    mount('/');
    const list = await timeline();
    await screen.findByText('Needs you');
    await screen.findByRole('list', { name: /Agents on/ });
    expect(document.body.textContent).not.toMatch(RAW_ID);
    expect(within(list).getByText('A project')).toBeTruthy();
    // The live session has no title yet, so its first line heads it with an "Untitled" tag; the one headed only by its id shows no id.
    expect(within(list).getAllByText('Untitled session')).toHaveLength(1);
    expect(items(list)[0]!.querySelector('a')!.textContent).toBe('UntitledCanopy parity verified');
    const kickers = items(list).map((li) => li.querySelector('div > div')!.textContent);
    expect(kickers.filter((k) => k!.includes('Pi from Myco'))).toHaveLength(1);
    expect(kickers.filter((k) => k!.includes('Cursor from Lin'))).toHaveLength(1);
    expect(kickers.filter((k) => k!.includes('Claude Code on Ada’s studio Mac'))).toHaveLength(2);
    const capture = document.querySelector('[data-capture]')!;
    // Another member's machine reads as that member's, never "A machine" and never its host name or id.
    expect(within(capture as HTMLElement).getByRole('list', { name: 'Agents on Ada’s studio Mac' })).toBeTruthy();
    expect(within(capture as HTMLElement).getByRole('list', { name: 'Other machines' }).textContent).toBe('Lin’s machine · Cursor, 17 h ago');
    expect(capture.textContent).not.toMatch(/\b[Aa] machine\b|Machine \d/);
    expect(within(capture as HTMLElement).getByRole('img', { name: 'Received recently' })).toBeTruthy();
  });

  it('folds a project\'s title runs within an hour into one item, across a session between them, and keeps other projects\' apart', () => {
    const window = { start: DAY_START, end: DAY_START + 24 * HOUR };
    const title = (id: string, at: number, projectId = P_MYCO) => run({ id, kind: 'title', task: 'title-summary', at, projectId, outcome: { spores: 0, sessions: 1, maps: 0 } });
    const between = session({ sessionId: '4f0d4d99-ce7a-5142-b05f-af5b4b7d6e55', projectId: P_MYCO, startedAt: NOW - 3 * HOUR - 2 * MINUTE });
    const entries = buildTimeline({
      sessions: [between],
      runs: [title('run_ta00000001', NOW - 3 * HOUR), title('run_ta00000002', NOW - 3 * HOUR - 4 * MINUTE), title('run_ta00000003', NOW - 5 * HOUR), title('run_ta00000004', NOW - 3 * HOUR - MINUTE, P_ATLAS)],
      spores: [], window, now: NOW,
    });
    expect(entries.map((e) => (e.type === 'session' ? 'session' : `${e.projectId === P_MYCO ? 'myco' : 'atlas'}:${e.runs.length}`))).toEqual(['myco:2', 'atlas:1', 'session', 'myco:1']);
  });

  it('heads a session by its title without capture markup, and an untitled one as "Untitled session" with its first line, never its agent', async () => {
    screenWidth(1280);
    const at = (h: number) => ({ startedAt: NOW - h * HOUR, firstReceivedAt: NOW - h * HOUR });
    server(day({ sessions: { cursor: null, rows: [
      session({ sessionId: 'a0000000-0000-5000-8000-000000000001', projectId: P_MYCO, ...at(1), agent: 'cursor', title: '<timestamp>Monday 09:12</timestamp> <user_query>Fix the release build</user_query>', label: 'x' }),
      session({ sessionId: 'a0000000-0000-5000-8000-000000000002', projectId: P_MYCO, ...at(2), title: null, label: 'claude-code', agent: 'claude-code' }),
      session({ sessionId: 'a0000000-0000-5000-8000-000000000003', projectId: P_MYCO, ...at(3), title: null, agent: 'claude-code', label: '<pasted_content id="a1">Why does the map read differ', summary: 'Compared both targets.' }),
      session({ sessionId: 'a0000000-0000-5000-8000-000000000004', projectId: P_MYCO, ...at(4), title: 'Named by id', memberId: 'mem_sirkirby_5a2d54af', memberLabel: 'sirkirby_5a2d54af', runtimeLabel: null }),
      session({ sessionId: 'a0000000-0000-5000-8000-000000000005', projectId: P_MYCO, ...at(5), title: null, label: 'Untitled session', agent: null }),
    ] }, work: { ...WORK, timeline: [] } }));
    mount('/');
    const list = await timeline();
    await waitFor(() => expect(items(list)).toHaveLength(5));
    const [titled, agentOnly, pasted, byId, empty] = items(list).map((li) => li.querySelector('a')!);
    expect(titled!.textContent).toBe('Fix the release build');
    expect(agentOnly!.textContent).toBe('Untitled session');
    expect(empty!.textContent).toBe('Untitled session');
    expect(within(empty!).getByText('Untitled session').className).toContain('text-muted');
    expect(pasted!.textContent).toBe('UntitledWhy does the map read differ');
    expect(within(agentOnly!).getByText('Untitled session').className).toContain('text-muted');
    expect(list.textContent).toContain('Compared both targets.');
    expect(list.textContent).not.toMatch(/<\/?(timestamp|user_query|pasted_content)|claude-code|sirkirby_5a2d54af/);
    expect(byId!.closest('li')!.textContent).toContain('Claude Code');
  });

  it('uses the shared harness-scoped display for headings', () => {
    expect(cleanSessionText('<timestamp>Tue</timestamp><user_query>Ship it</user_query>', 'cursor')).toBe('Ship it');
    expect(cleanSessionText('<command-name>/model</command-name>', 'claude-code')).toBe('/model');
    expect(cleanSessionText('<command-name>/review</command-name><command-args>the parser</command-args>', 'claude-code')).toBe('/review the parser');
    expect(cleanSessionText('<system-reminder>keep</system-reminder>', 'opencode')).toBe('<system-reminder>keep</system-reminder>');
    expect(cleanSessionText('Fix <skill> handling in capture', 'claude-code')).toBe('Fix <skill> handling in capture');
    expect(cleanSessionText('', null)).toBeNull();
    expect(sessionHeading({ sessionId: 's1', title: null, label: 's1', agent: null })).toEqual({ titled: false, firstPrompt: null });
    expect(sessionHeadingText({ sessionId: 's1', title: null, label: 'Untitled session', agent: null })).toBe('Untitled session');
  });

  it('preserves personal and incomplete markup within its harness', () => {
    for (const text of ['Fix <user_query> handling in capture', 'Fix `<user_query>` handling in capture', '`<timestamp>` parsing drops zone', '<timesta', '<timestamp']) {
      expect(cleanSessionText(text, 'cursor')).toBe(text);
    }
    expect(cleanSessionText('<timestamp>Monday 09:1', 'cursor')).toBe('Monday 09:1');
    expect(cleanSessionText('<pasted_content id="a1">   ', 'claude-code')).toBeNull();
    expect(cleanSessionText('<pasted_content id="a1">stack trace</pasted_content> Why does this fail on Linux?', 'claude-code')).toBe('Why does this fail on Linux?');
    expect(cleanSessionText('<pasted_content id="a1">Why does this fail on Linux?', 'claude-code')).toBe('Why does this fail on Linux?');
  });

  it('uses member labels and falls back to the login or You for identifier labels', () => {
    expect(memberLabel({ id: 'mem_sirkirby_5a2d54af', label: 'sirkirby_5a2d54af' })).toBeNull();
    expect(memberLabel({ id: 'mem_Hn5-pC0dJfA9sE_u', label: 'mem_Hn5-pC0dJfA9sE_u' })).toBeNull();
    expect(memberLabel({ id: 'mem_1', label: 'Ada' })).toBe('Ada');
    expect(memberDisplayName({ id: 'mem_sirkirby_5a2d54af', label: 'sirkirby_5a2d54af' }, 'sirkirby')).toBe('sirkirby');
    expect(memberDisplayName({ id: 'mem_x', label: null }, undefined)).toBe('You');
  });

  it('names the signed-in member in the account block by their login when their label is only their id', async () => {
    screenWidth(1280);
    server(day({}, { sub: '9', login: 'sirkirby', member: { id: 'mem_sirkirby_5a2d54af', label: 'sirkirby_5a2d54af', role: 'admin' } }));
    mount('/');
    expect(await screen.findByRole('button', { name: 'Account and appearance for sirkirby' })).toBeTruthy();
    expect(screen.getByRole('complementary', { name: 'Navigation' }).textContent).not.toContain('sirkirby_5a2d54af');
  });

  it('names a machine by its name to its own member, by its member to anyone else, and says a missing name is missing', () => {
    const lin = { id: 'mem_Hn5pC0dJfA9sEu', label: 'Lin' };
    const names = machineNames([
      { machineId: 'a', machineName: null, member: lin },
      { machineId: 'b', machineName: 'Ada’s studio Mac', member: { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada' } },
      { machineId: 'c', machineName: '  ', member: lin },
      { machineId: 'd', machineName: null, member: { id: 'mem_harness', label: 'Myco' } },
      // A member who joined without a name has only their id as a label, which is never shown.
      { machineId: 'e', machineName: null, member: { id: 'mem_Qz81', label: 'mem_Qz81' } },
      { machineId: 'f', machineName: null, member: null },
    ]);
    expect([...names.values()]).toEqual(['Lin’s machine', 'Ada’s studio Mac', 'Another of Lin’s machines', 'Myco’s machine', 'A machine with no name (1)', 'A machine with no name (2)']);
    expect([...machineNames([{ machineId: 'a', machineName: null, member: null }, { machineId: 'b', machineName: 'Box', member: null }]).values()]).toEqual(['A machine with no name', 'Box']);
  });

  it('says where work ran by one rule on every page: the viewer\'s machine "on" it, another member\'s "from" them', () => {
    const ada = { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada' };
    const lin = { id: 'mem_Hn5pC0dJfA9sEu', label: 'Lin' };
    // A session's kicker and facts, and a capture row: the viewer is Ada.
    expect(workPlace('sirkirby-mbp', ada, ada.id)).toEqual({ line: 'on sirkirby-mbp', machine: 'sirkirby-mbp', own: true });
    expect(workPlace(null, ada, ada.id)).toEqual({ line: 'on your machine', machine: 'A machine of yours with no name', own: true });
    expect(workPlace(null, lin, ada.id)).toEqual({ line: 'from Lin', machine: 'Lin’s machine', own: false });
    expect(workPlace(null, { id: 'mem_harness', label: null }, ada.id)).toEqual({ line: 'from Myco', machine: 'Myco’s machine', own: false });
    expect(workPlace(null, null, ada.id)).toBeNull();
    // A run's line on Myco's work: the viewer's machines read "on", named or not, never "from you".
    const name = (id: string) => (id === ada.id ? 'you' : id === lin.id ? 'Lin' : null);
    const lines = [
      ranOn({ machineName: 'sirkirby-mbp', member: ada } as never, name)!.list,
      ranOn({ machineName: null, member: ada } as never, name)!.list,
      ranOn({ machineName: null, member: lin } as never, name)!.list,
    ];
    expect(lines).toEqual(['on sirkirby-mbp', 'on your machine', 'from Lin']);
    expect(lines.some((line) => line === 'from you')).toBe(false);
    // Capture: the viewer's own unnamed machine says its name is missing, never the viewer's name.
    const names = machineNames([
      { machineId: 'a', machineName: null, member: ada },
      { machineId: 'b', machineName: null, member: ada },
      { machineId: 'c', machineName: null, member: lin },
    ], ada.id);
    expect([...names.values()]).toEqual(['A machine of yours with no name', 'Another machine of yours with no name', 'Lin’s machine']);
  });

  it('gives an admin "Needs you", each item with its problem, detail and one action', async () => {
    screenWidth(1280);
    server(day());
    mount('/');
    const panel = (await screen.findByText('Needs you')).closest('[data-needs-you]') as HTMLElement;
    const rows = [...panel.querySelectorAll('[data-needs-you-item]')];
    expect(rows.map((row) => row.querySelector('p')!.textContent)).toEqual([
      'Last backup was on Sep 1',
      '3 code map updates failed',
      'An access key expires in 3 days',
    ]);
    expect(within(panel).getByText('3')).toBeTruthy();
    expect(within(panel).getByRole('link', { name: 'See the last attempt →' }).getAttribute('href')).toBe(`/p/${P_MYCO}/work/runs/run_c19f7a0e55`);
    expect(panel.textContent).toContain('In Myco.');
    expect(panel.textContent).toContain('In a project you can’t see here.');
  });

  it('says "Nothing needs you" in one line when nothing does, and names any check it could not read', async () => {
    screenWidth(1280);
    server(day({ attention: { items: [], unavailable: ['backup_overdue'] } }));
    mount('/');
    const heading = await screen.findByRole('heading', { name: 'Some checks could not be read' });
    const panel = heading.closest('[data-needs-you]')!;
    expect(panel.querySelectorAll('[data-needs-you-item]')).toHaveLength(0);
    expect(panel.textContent).toContain('Couldn’t check backups just now.');
    expect(panel.textContent).not.toContain('Nothing needs you');
  });

  it('never asks a member\'s browser about the server\'s health, and shows them no "Needs you" while their machines capture everything', async () => {
    screenWidth(1280);
    const asked = server(day({}, MEMBER));
    mount('/');
    await timeline();
    await screen.findByRole('list', { name: /Agents on/ });
    await waitFor(() => expect(asked.some((url) => url.pathname === '/api/uncaptured')).toBe(true));
    expect(asked.some((url) => url.pathname === '/api/attention')).toBe(false);
    expect(document.querySelectorAll('[data-needs-you]')).toHaveLength(0);
    expect(screen.queryByText(/needs you/i)).toBeNull();
    expect(screen.queryByLabelText(/needs you/i)).toBeNull();
    expect(document.querySelector('[data-upkeep]')!.textContent).toBe('Search kept up to date · 1 h ago · 1 retry along the way');
  });

  it('does not read administrator attention when the server projection denies it', async () => {
    screenWidth(1280);
    const asked = server(day({}, { ...ADMIN, permissions: { settings: { allowed: false, reason: 'Administration is unavailable.' } } }));
    mount('/');
    await timeline();
    await waitFor(() => expect(asked.some((url) => url.pathname === '/api/uncaptured')).toBe(true));
    expect(asked.some((url) => url.pathname === '/api/attention')).toBe(false);
  });

  it('drops what it told an administrator once the viewer no longer is one', async () => {
    screenWidth(1280);
    let who: unknown = ADMIN;
    const full = { kind: 'storage_filling', tone: 'bad', sizeBytes: 500_000_000, limitBytes: 500_000_000, reachesAt: null };
    server({ ...day({ attention: { items: [full], unavailable: [], storage: null } }), '/auth/me': () => Response.json(dashboardMe(who)) });
    mount('/');
    expect(await screen.findByText('The database is at its size limit')).toBeTruthy();
    who = MEMBER;
    await client.invalidateQueries({ queryKey: ['me'] });
    await waitFor(() => expect(screen.queryByText('The database is at its size limit')).toBeNull());
  });

  it('keeps search upkeep to one quiet line, with Upkeep for an admin', async () => {
    screenWidth(1280);
    server(day());
    mount('/');
    await timeline();
    const line = await waitFor(() => document.querySelector('[data-upkeep]') as HTMLElement);
    expect(within(line).getByRole('link', { name: 'Upkeep →' }).getAttribute('href')).toBe('/settings/advanced#upkeep');
    expect(within(line).getByRole('img', { name: 'Up to date' })).toBeTruthy();
  });

  it('says a quiet day in one line and links to yesterday, which reads that day and links back', async () => {
    const asked = server(day({ sessions: { rows: [], cursor: null }, work: { ...WORK, timeline: [] }, spores: { spores: [], total: 0 } }));
    mount('/');
    expect(await screen.findByText('Nothing today')).toBeTruthy();
    const yesterday = screen.getByRole('link', { name: 'Yesterday’s work →' });
    expect(yesterday.getAttribute('href')).toBe(`/?day=${YESTERDAY}`);
    fireEvent.click(yesterday);
    expect(await screen.findByRole('heading', { level: 1, name: 'Monday, September 28' })).toBeTruthy();
    expect(await screen.findByText('Nothing this day')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to today' }).getAttribute('href')).toBe('/');
    const work = asked.filter((url) => url.pathname === '/api/work').at(-1)!;
    const start = new Date(2026, 8, 28).getTime();
    expect([work.searchParams.get('since'), work.searchParams.get('until')]).toEqual([String(start), String(DAY_START)]);
  });

  it('counts a past day\'s lede off that day alone, even when the server answers later sessions too', async () => {
    const yesterdayAt = (h: number) => ({ startedAt: DAY_START - h * HOUR, firstReceivedAt: DAY_START - h * HOUR, lastReceivedAt: DAY_START - h * HOUR + MINUTE, endedAt: DAY_START - h * HOUR + MINUTE });
    server(day({
      sessions: { cursor: null, rows: [
        ...SESSIONS,
        session({ sessionId: 'b0000000-0000-5000-8000-000000000001', projectId: P_MYCO, title: 'Yesterday one', ...yesterdayAt(2) }),
        session({ sessionId: 'b0000000-0000-5000-8000-000000000002', projectId: P_ATLAS, title: 'Yesterday two', ...yesterdayAt(5) }),
      ] },
      work: { ...WORK, timeline: [0, 1].map(i => run({ id: `card-${i}`, kind: 'card', task: 'turn-cards', at: yesterdayAt(3).startedAt - i * MINUTE })) },
    }));
    mount(`/?day=${YESTERDAY}`);
    const list = await timeline();
    await waitFor(() => expect(items(list)).toHaveLength(3));
    // Runs starts with the last 24 hours, which an older day is not in.
    expect(within(list).getByRole('link', { name: 'Myco summarized session turns in 2 runs' }).getAttribute('href')).toBe(`/p/${P_MYCO}/work?outcome=card&runs=all`);
    expect(lede()).toBe('Your agents ran 2 sessions in Myco and Atlas web.');
  });

  it('says the day held more than it read instead of calling it quiet', async () => {
    let pages = 0;
    server({ ...day({ work: { ...WORK, timeline: [] }, spores: { spores: [], total: 0 } }), '/api/sessions': () => { pages += 1; return Response.json({ rows: [], cursor: `c${pages}` }); } });
    mount('/');
    expect(await screen.findByText('This day held more than the timeline lists; the newest are shown.')).toBeTruthy();
    expect(screen.queryByText('Nothing today')).toBeNull();
    expect(pages).toBe(5);
  });

  it('links a code map update to the project\'s code map', async () => {
    server(day({ work: { ...WORK, timeline: [run({ id: 'run_m0000000ok', kind: 'map', task: 'canopy-map', at: NOW - HOUR, outcome: { spores: 0, sessions: 0, maps: 1 } })] } }));
    mount('/');
    const list = await timeline();
    expect(within(list).getByRole('link', { name: 'Myco updated the code map' }).getAttribute('href')).toBe(`/p/${P_MYCO}/knowledge/map`);
  });

  it('keeps unchanged map and title checks out of Today’s output timeline and counts', async () => {
    const unchanged = [
      run({ id: 'unchanged-map', kind: 'map', task: 'canopy-map', result: 'unchanged' }),
      run({ id: 'unchanged-title', kind: 'title', task: 'title-summary', result: 'unchanged', sessionId: SESSIONS[1]!.sessionId, projectId: P_ATLAS }),
    ];
    const entries = buildTimeline({ sessions: SESSIONS, runs: unchanged, spores: [], window: { start: DAY_START, end: DAY_START + 24 * HOUR }, now: NOW });
    expect(ledeCounts(entries)).toMatchObject({ work: 0, spores: 0, sessions: 4 });
    server(day({ work: { ...WORK, timeline: unchanged }, spores: { spores: [], total: 0 } }));
    mount('/');
    const list = await timeline();
    expect(items(list)).toHaveLength(4);
    expect(list.textContent).not.toMatch(/Myco updated|Myco titled|Sessions it titled/);
    expect(list.querySelector(`a[href="/p/${P_MYCO}/knowledge/map"]`)).toBeNull();
  });

  it('describes unchanged checks honestly when a caller asks for their headline', () => {
    for (const [kind, task] of [['map', 'canopy-map'], ['title', 'title-summary']] as const) {
      expect(workHeadline(kind, [run({ id: `unchanged-${kind}`, kind, task, result: 'unchanged' })])).toBe('Myco checked and changed nothing');
    }
  });

  it('folds card runs and names both curation outcomes while keeping unchanged title checks out of their group', async () => {
    const titled = Array.from({ length: 4 }, (_, i) => run({ id: `titled-${i}`, kind: 'title', task: 'title-summary', at: NOW - HOUR - i * MINUTE, outcome: { spores: 0, sessions: 1, maps: 0 } }));
    const unchanged = Array.from({ length: 4 }, (_, i) => run({ id: `unchanged-${i}`, kind: 'title', task: 'title-summary', result: 'unchanged', at: NOW - HOUR - (i + 4) * MINUTE }));
    expect(workHeadline('title', [...titled, ...unchanged])).toBe('Myco titled and summarized 4 sessions');
    const cards = [0, 1].map(i => run({ id: `card-${i}`, kind: 'card', task: 'turn-cards', at: NOW - i * MINUTE }));
    const curated = [
      run({ id: 'spore-decision', kind: 'spore-curation', task: 'curate-spores' }),
      run({ id: 'plan-decision', kind: 'plan-curation', task: 'curate-plans' }),
    ];
    server(day({ work: { ...WORK, timeline: [...titled, ...unchanged, ...cards, ...curated] }, spores: { spores: [], total: 0 } }));
    mount('/');
    const list = await timeline();
    const group = within(list).getByText('Myco titled and summarized 4 sessions').closest('li')!;
    // None of the titled sessions is among the day's, so no row follows the line.
    expect(within(group).queryByRole('list')).toBeNull();
    const summarized = within(list).getByRole('link', { name: 'Myco summarized session turns in 2 runs' });
    expect(summarized.getAttribute('href')).toBe(`/work/history?project=${P_MYCO}&task=turn-cards#runs-all`);
    expect(within(summarized.closest('li')!).queryByRole('list')).toBeNull();
    expect(within(list).getByRole('link', { name: 'Myco curated overlapping spores' })).toBeTruthy();
    expect(within(list).getByRole('link', { name: 'Myco curated stale plans' })).toBeTruthy();
  });

  it('counts only published spores in mixed work entries', () => {
    const produced = run({ id: 'published-spores', kind: 'learn', task: 'extract-curate', outcome: { spores: 2, sessions: 1, maps: 0 } });
    const unchanged = run({ id: 'unchanged-spores', kind: 'learn', task: 'extract-curate', result: 'unchanged', outcome: { spores: 9, sessions: 3, maps: 0 } });
    const entry = { type: 'work' as const, key: 'mixed', at: NOW, projectId: P_MYCO, kind: 'learn' as const, runs: [produced, unchanged], spores: [], titled: [] };
    expect(sporesWritten(entry)).toBe(2);
    expect(ledeCounts([entry]).spores).toBe(2);
    expect(workHeadline('learn', entry.runs)).toBe('Myco learned 2 spores from 1 session');
    expect(workHeadline('learn', [{ ...produced, result: 'cancelled' }])).toBe('Myco learned 2 spores from 1 session; one run was cancelled');
  });

  it('asks again whenever capture or runs move while it shows today, never by the clock, and not at all for a past day', async () => {
    server(day());
    mount('/');
    await timeline();
    await screen.findByText('Needs you');
    const observed = (key: string) => client.getQueryCache().findAll({ queryKey: [key] }).flatMap((query) => query.observers.map((o) => o.options));
    for (const key of ['today', 'work', 'attention', 'status']) {
      const options = observed(key);
      expect(options.length).toBeGreaterThan(0);
      for (const option of options) {
        expect({ key, interval: option.refetchInterval }).toEqual({ key, interval: false });
        expect((option.meta as { follows?: string[] } | undefined)?.follows?.length ?? 0).toBeGreaterThan(0);
      }
    }
    cleanup();
    client.clear();
    server(day());
    mount(`/?day=${YESTERDAY}`);
    await screen.findByRole('heading', { level: 1, name: 'Monday, September 28' });
    for (const key of ['today', 'work']) for (const option of observed(key)) expect({ interval: option.refetchInterval, meta: option.meta }).toEqual({ interval: false, meta: undefined });
  });

  it('narrows to one project at /p/:project, asking only for it, and marks Today in the nav', async () => {
    screenWidth(1280);
    const asked = server(day({ sessions: { rows: SESSIONS.filter((s) => s.projectId === P_MYCO), cursor: null } }));
    mount(`/p/${P_MYCO}`);
    const list = await timeline();
    for (const path of ['/api/sessions', '/api/spores', '/api/work']) {
      expect(asked.filter((url) => url.pathname === path).every((url) => url.searchParams.getAll('project').join() === P_MYCO)).toBe(true);
    }
    // One project needs no project name on each item.
    expect(within(list).queryByText('Myco')).toBeNull();
    const pages = screen.getByRole('navigation', { name: 'Pages' });
    expect([...pages.querySelectorAll('a[aria-current="page"]')].map((a) => a.textContent)).toEqual(['Today']);
  });

  it('links Today in the nav to / on every project\'s Today form, and the scope switcher leads to a project and back', async () => {
    screenWidth(1280);
    server(day());
    mount('/');
    const pages = await screen.findByRole('navigation', { name: 'Pages' });
    expect(within(pages).getByRole('link', { name: 'Today' }).getAttribute('href')).toBe('/');
    expect(within(pages).getByRole('link', { name: 'Today' }).getAttribute('aria-current')).toBe('page');
    const open = async () => {
      fireEvent.keyDown(await screen.findByRole('button', { name: /^Showing: / }), { key: 'Enter' });
      return screen.findByRole('menu', { name: /^Showing: / });
    };
    const myco = within(await open()).getAllByRole('menuitemradio').find((a) => a.textContent!.includes('Myco'))!;
    expect(myco.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(myco);
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/p/${P_MYCO}`));
    fireEvent.click(within(await open()).getByRole('menuitemradio', { name: 'All projects' }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/'));
  });

  it('puts "Needs you" in one line at the top on a phone, which opens to the items', async () => {
    screenWidth(390);
    server(day());
    mount('/');
    const summary = await screen.findByRole('button', { name: /3 things need you/ });
    expect(summary.textContent).toContain('Last backup was on Sep 1, and 2 more');
    const page = document.querySelector('[data-today]')!;
    expect(page.firstElementChild!.contains(summary)).toBe(true);
    fireEvent.click(summary);
    await waitFor(() => expect(page.querySelectorAll('[data-needs-you-item]')).toHaveLength(3));
  });

  it('lists a repository Myco isn\'t capturing yet beside the rest, with why, what its machine keeps, and a way to connect it', async () => {
    screenWidth(1280);
    const posts: { path: string; body: unknown }[] = [];
    let waiting = [repository(), repository({ machineId: 'mt_buildbox_mach', machineName: null, rootKey: 'ffeeddccbbaa9988', label: 'notes', remote: null, reason: 'no_remote', held: 'full', misses: 1, lastSeenAt: NOW - 20 * MINUTE })];
    server({
      ...day(),
      '/api/uncaptured': () => Response.json(waitingOn(waiting)),
      '/api/uncaptured/mt_studio_machine/a1b2c3d4e5f60718/connect': (url, init) => {
        posts.push({ path: url.pathname, body: JSON.parse(String(init?.body)) });
        waiting = waiting.slice(1);
        return Response.json({ connected: true, machineId: 'mt_studio_machine', rootKey: 'a1b2c3d4e5f60718', projectId: P_ATLAS });
      },
    });
    mount('/');
    const panel = (await screen.findByText('Needs you')).closest('[data-needs-you]') as HTMLElement;
    // Two repositories are one line of "Needs you", a count and no names, losing work where either machine has stopped keeping it, that a Review lists.
    const group = await waitFor(() => panel.querySelector('[data-repositories]') as HTMLElement);
    expect(within(panel).getByText('4')).toBeTruthy();
    expect(group.getAttribute('data-needs-you-item')).toBe('bad');
    expect(group.textContent).toBe('2 repositories aren’t being captured yetWork in 1 of them isn’t being kept. Connect each to a project, or dismiss the ones Myco shouldn’t ask about.Review');
    fireEvent.click(within(group).getByRole('button', { name: 'Review' }));
    const review = await screen.findByRole('dialog', { name: '2 repositories aren’t being captured yet' });
    const [widget, notes] = [...review.querySelectorAll('[data-repository]')] as HTMLElement[];
    expect(widget!.getAttribute('data-needs-you-item')).toBe('warn');
    expect(widget!.textContent).toContain('widget isn’t being captured yet');
    expect(widget!.textContent).toContain('It’s outside the folders Ada’s studio Mac captures.');
    expect(widget!.textContent).toContain('kept on Ada’s studio Mac for 7 days');
    expect(widget!.textContent).toContain('3 sessions on Ada’s studio Mac so far, most recently 2 h ago.');
    expect(notes!.getAttribute('data-needs-you-item')).toBe('bad');
    expect(notes!.textContent).toContain('It has no git remote');
    expect(notes!.textContent).toContain('Your machine has kept all it can; newer work there isn’t being kept.');
    expect(review.textContent).not.toMatch(RAW_ID);
    expect(review.textContent).not.toMatch(/uncaptured/i);

    fireEvent.click(within(widget!).getByRole('button', { name: 'Connect widget' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connect widget' });
    expect(dialog.textContent).toContain('Ada’s studio Mac starts capturing it at the next agent session there');
    fireEvent.click(within(dialog).getByRole('combobox', { name: /^Project(?::|$)/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'Atlas web' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect repository' }));
    await waitFor(() => expect(posts).toEqual([{ path: '/api/uncaptured/mt_studio_machine/a1b2c3d4e5f60718/connect', body: { projectId: P_ATLAS } }]));
    // One left is its own line again.
    await waitFor(() => expect(panel.querySelector('[data-repositories]')).toBeNull());
    expect(panel.querySelectorAll('[data-repository]')).toHaveLength(1);
    expect(panel.querySelector('[data-connected]')!.textContent).toBe('widget is connected. Ada’s studio Mac starts capturing it at the next agent session there.');
  });

  it('says each refusal by the code the server names it with, never by its words', async () => {
    screenWidth(1280);
    const lins = repository({ member: { id: MEMBER.member.id, label: 'Lin' }, machineName: null, machineId: 'mt_buildbox_mach' });
    let answer: () => Response = () => Response.json({ error: 'auto_create_off', reason: 'words the dashboard never matches' }, { status: 400 });
    const bodies: unknown[] = [];
    server({
      ...day({ uncaptured: { items: [lins] } }, MEMBER),
      '/api/uncaptured/mt_buildbox_mach/a1b2c3d4e5f60718/connect': (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return answer(); },
    });
    mount('/');
    fireEvent.click(await screen.findByRole('button', { name: 'Connect widget' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connect widget' });
    expect(within(dialog).getByRole('combobox', { name: /^Project(?::|$)/ }).textContent).toBe('Let Myco choose');
    const refusal = async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Connect repository' }));
      return (await within(dialog).findByRole('alert')).textContent;
    };
    expect(await refusal()).toBe('You can’t start a new project here. Choose an existing project for it.');
    for (const [next, words] of [
      [() => Response.json({ error: 'moved_away', reason: 'This repository moved to another server.' }, { status: 409 }), 'This repository moved to another server.'],
      [() => Response.json({ error: 'remote_bound', reason: 'x' }, { status: 409 }), 'Another project already holds its remote. Choose “Let Myco choose” to connect it there.'],
      [() => Response.json({ error: 'archived', reason: 'x' }, { status: 409 }), 'The project it belongs to is archived. An admin can restore it from Projects.'],
      [() => Response.json({ error: 'repository_held', reason: 'x' }, { status: 409 }), 'That repository is already connected to a Project you are not in. Ask an administrator to add you.'],
      [() => Response.json({ error: 'internal' }, { status: 500 }), 'Myco couldn’t connect it just now. Try again.'],
    ] as const) {
      answer = next;
      await waitFor(async () => expect(await refusal()).toBe(words));
    }
    expect(bodies[0]).toEqual({});
  });

  it('asks for a project, with nothing chosen, where its member may not start one', async () => {
    screenWidth(1280);
    const bodies: unknown[] = [];
    server({
      ...day({ uncaptured: { items: [repository({ reason: 'auto_create_off' })] } }),
      '/api/uncaptured/mt_studio_machine/a1b2c3d4e5f60718/connect': (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ connected: true, machineId: 'mt_studio_machine', rootKey: 'a1b2c3d4e5f60718', projectId: P_MYCO });
      },
    });
    mount('/');
    fireEvent.click(await screen.findByRole('button', { name: 'Connect widget' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connect widget' });
    const field = within(dialog).getByRole('combobox', { name: /^Project(?::|$)/ });
    expect(field.textContent).toBe('Choose a project');
    expect((within(dialog).getByRole('button', { name: 'Connect repository' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(field);
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Myco', 'Atlas web']);
    fireEvent.click(screen.getByRole('option', { name: 'Myco' }));
    expect((within(dialog).getByRole('button', { name: 'Connect repository' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect repository' }));
    await waitFor(() => expect(bodies).toEqual([{ projectId: P_MYCO }]));
  });

  it('offers no connect for a repository an archived project holds, and points an admin to where it is restored', async () => {
    screenWidth(1280);
    const archived = repository({ reason: 'archived' });
    server(day({ uncaptured: { items: [archived] } }));
    mount('/');
    const row = await present('[data-repository]');
    expect(row.textContent).toContain('The project it belongs to is archived. An admin can restore it from Projects.');
    expect(within(row).queryByRole('button', { name: /^Connect/ })).toBeNull();
    expect(within(row).getByRole('link', { name: 'Open Projects →' }).getAttribute('href')).toBe('/projects');
    cleanup();
    client.clear();
    server(day({ uncaptured: { items: [{ ...archived, member: { id: MEMBER.member.id, label: 'Lin' } }] } }, MEMBER));
    mount('/');
    const mine = await present('[data-repository]');
    expect(within(mine).queryByRole('button', { name: /^Connect/ })).toBeNull();
    expect(within(mine).queryByRole('link')).toBeNull();
  });

  it('stops asking about a repository under a folder its member names, and says when that folder could not be used', async () => {
    screenWidth(1280);
    const bodies: unknown[] = [];
    let waiting = [repository()];
    server({
      ...day(),
      '/api/uncaptured': () => Response.json(waitingOn(waiting)),
      '/api/uncaptured/mt_studio_machine/a1b2c3d4e5f60718/dismiss': (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { folder?: string };
        bodies.push(body);
        if (body.folder === 'scratch') return Response.json({ error: 'bad_request', reason: 'Nothing was dismissed.' }, { status: 400 });
        if (body.folder === undefined) return Response.json({ error: 'dismissed_list', reason: 'Nothing was dismissed.' }, { status: 400 });
        waiting = [];
        return Response.json({ dismissed: true, machineId: 'mt_studio_machine', rootKey: 'a1b2c3d4e5f60718', folder: body.folder ?? null });
      },
    });
    mount('/');
    const row = await present('[data-repository]');
    fireEvent.click(within(row).getByRole('button', { name: 'Dismiss' }));
    expect((await within(row).findByRole('alert')).textContent).toBe('This machine’s list of dismissed repositories can’t take any more. Ask again about some on the machine’s page first.');
    bodies.length = 0;
    fireEvent.click(within(row).getByRole('button', { name: 'Never ask about a folder…' }));
    const folder = within(row).getByLabelText('Never ask about anything under this folder');
    for (const value of ['scratch', '~/scratch']) {
      fireEvent.change(folder, { target: { value } });
      fireEvent.click(within(row).getByRole('button', { name: 'Never ask' }));
      await waitFor(() => expect(bodies).toHaveLength(value === 'scratch' ? 1 : 2));
      if (value === 'scratch') await waitFor(() => expect(within(row).getByRole('alert').textContent).toBe('Myco couldn’t use that folder. Start it with ~/ or / and name a folder below it.'));
    }
    await waitFor(() => expect(document.querySelector('[data-repository]')).toBeNull());
    expect(bodies).toEqual([{ folder: 'scratch' }, { folder: '~/scratch' }]);
  });

  it('asks about the folders with no git remote once, shows where each lies when asked, and ends them with one choice', async () => {
    screenWidth(1280);
    const bodies: unknown[] = [];
    let answer = { ...waitingOn(IN_CLAUDE), groups: [CLAUDE], remoteless: [REMOTELESS] }, refuse = true;
    server({
      ...day(),
      '/api/uncaptured': () => Response.json(answer),
      '/api/uncaptured/mt_studio_machine/e1/dismiss': (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        if (refuse) { refuse = false; return Response.json({ error: 'bad_request', reason: 'words the dashboard never matches' }, { status: 400 }); }
        answer = waitingOn();
        return Response.json({ dismissed: true, machineId: 'mt_studio_machine', rootKey: 'e1', folder: null });
      },
    });
    mount('/');
    const row = await present('[data-remoteless]');
    expect(row.textContent).toContain('3 folders with no git remote on Ada’s studio Mac');
    expect(within(row.closest('[data-needs-you]') as HTMLElement).getByText('4')).toBeTruthy();
    expect(row.querySelector('[data-repository]')).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: 'Show them' }));
    expect([...row.querySelectorAll('[data-repository] p:first-child')].map((title) => title.textContent)).toEqual(['s1 in claude', 's2', 's3']);
    expect([...row.querySelectorAll('[data-place]')].map((place) => place.textContent)).toEqual(['…/work/claude/s1', '…/work/claude/s2', '…/work/claude/s3']);
    fireEvent.click(within(row).getByRole('button', { name: 'Never ask about claude' }));
    expect((await within(row).findByRole('alert')).textContent).toBe('This machine holds as many folders as it can. Remove one from its settings first.');
    fireEvent.click(within(row).getByRole('button', { name: 'Dismiss all 3' }));
    await waitFor(() => expect(document.querySelector('[data-remoteless]')).toBeNull());
    expect(bodies).toEqual([{ folderKey: 'f01de5' }, { withoutRemote: true }]);
  });

  it('counts folders with no git remote with the rest in one line, and reviews them as one beside each repository with a remote', async () => {
    screenWidth(1280);
    const all = { groups: [{ ...CLAUDE, within: 'work', repositories: 120, losing: 2 }], remoteless: [{ ...REMOTELESS, repositories: 120, losing: 2 }], waiting: { repositories: 121, losing: 2 } };
    // Between the two reads most of them are dismissed elsewhere, and a repository moves to the next page.
    const older = [repository(), repository({ label: 'older', rootKey: 'ee' }), repository({ label: 'elsewhere', machineId: 'mt_laptop_machine' })];
    const left = { groups: [], remoteless: [REMOTELESS], waiting: { repositories: 6, losing: 0 } };
    let reads = 0;
    server({ ...day(), '/api/uncaptured': (url) => url.searchParams.get('cursor') === null ? Response.json({ ...all, items: [...IN_CLAUDE, repository()], cursor: 'next' })
      : (reads += 1) === 1 ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json({ ...left, items: older, cursor: null }) });
    mount('/');
    const group = await present('[data-repositories]');
    expect(group.textContent).toContain('121 repositories aren’t being captured yetWork in 2 of them isn’t being kept.');
    fireEvent.click(within(group).getByRole('button', { name: 'Review' }));
    const review = await screen.findByRole('dialog', { name: '121 repositories aren’t being captured yet' });
    expect(review.querySelectorAll('[data-repository]')).toHaveLength(1);
    fireEvent.click(within(review).getByRole('button', { name: 'Show them' }));
    expect(review.querySelectorAll('[data-repository]')).toHaveLength(4);
    expect(review.querySelector('[data-remoteless]')!.textContent).toContain('120 folders with no git remote on Ada’s studio Mac');
    expect(review.querySelector('[data-remoteless]')!.textContent).toContain('These are the 3 most recent. The machine’s page lists every one.');
    // Those past the first page are read when asked for, again after a read that failed, and each is listed once.
    expect(review.textContent).toContain('Showing 4 of 121 repositories');
    fireEvent.click(within(review).getByRole('button', { name: 'Show more' }));
    await within(review).findByRole('alert');
    fireEvent.click(within(review).getByRole('button', { name: 'Show more' }));
    await within(review).findByText('older isn’t being captured yet');
    expect([...review.querySelectorAll('[data-repository] p:first-child')].map((title) => title.textContent!.replace(' isn’t being captured yet', '')))
      .toEqual(['widget', 'older', 'elsewhere', 's1 in claude', 's2', 's3']);
    expect(screen.getByRole('dialog', { name: '6 repositories aren’t being captured yet' })).toBe(review);
    expect(within(review).queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(within(review).queryByRole('alert')).toBeNull();
  });

  it('reads on where every one has no git remote, again after a read that failed', async () => {
    screenWidth(1280);
    const all = { groups: [], remoteless: [{ ...REMOTELESS, repositories: 4 }], waiting: { repositories: 4, losing: 0 } };
    let reads = 0;
    server({ ...day(), '/api/uncaptured': (url) => url.searchParams.get('cursor') === null ? Response.json({ ...all, items: IN_CLAUDE, cursor: 'next' })
      : (reads += 1) === 1 ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json({ ...all, items: [repository({ label: 'older', rootKey: 'ee', remote: null, reason: 'no_remote' })], cursor: null }) });
    mount('/');
    const row = await present('[data-remoteless]');
    fireEvent.click(within(row).getByRole('button', { name: 'Show them' }));
    expect(row.textContent).toContain('Showing 3 of 4 repositories');
    fireEvent.click(within(row).getByRole('button', { name: 'Show more' }));
    await within(row).findByRole('alert');
    fireEvent.click(within(row).getByRole('button', { name: 'Show more' }));
    await within(row).findByText('older');
    expect(row.querySelectorAll('[data-repository]')).toHaveLength(4);
    expect(within(row).queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('tells a member when their repositories could not be read, on a wide screen and on a phone', async () => {
    for (const width of [1280, 390]) {
      screenWidth(width);
      server({ ...day({}, MEMBER), '/api/uncaptured': () => Response.json({ error: 'internal' }, { status: 500 }) });
      mount('/');
      const panel = (await screen.findByText('Some checks could not be read')).closest('[data-needs-you]') as HTMLElement;
      await waitFor(() => expect(panel.textContent).toContain('Couldn’t check repositories just now.'));
      expect(within(panel).queryByRole('img', { name: 'All clear' })).toBeNull();
      cleanup();
      client.clear();
    }
  });

  it('shows a member "Needs you" with their own repositories alone, on a wide screen and on a phone', async () => {
    const mine = repository({ member: { id: MEMBER.member.id, label: 'Lin' }, machineName: 'Lin’s desk', held: 'expired' });
    screenWidth(1280);
    const asked = server(day({ uncaptured: { items: [mine] } }, MEMBER));
    mount('/');
    const panel = (await screen.findByText('Needs you')).closest('[data-needs-you]') as HTMLElement;
    expect(panel.querySelectorAll('[data-needs-you-item]')).toHaveLength(1);
    expect(panel.textContent).toContain('Work there older than 7 days wasn’t kept.');
    expect(asked.some((url) => url.pathname === '/api/attention')).toBe(false);
    cleanup();
    client.clear();
    screenWidth(390);
    server(day({ uncaptured: { items: [mine] } }, MEMBER));
    mount('/');
    const summary = await screen.findByRole('button', { name: /1 thing needs you/ });
    expect(summary.textContent).toContain('widget isn’t being captured yet');
  });

  it('shows the failed read in words with a retry, never an endless load', async () => {
    server({ ...day(), '/api/work': () => Response.json({ error: 'boom' }, { status: 503 }) });
    mount('/');
    expect(await screen.findByText('The server had a problem')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

describe('Today\'s words', () => {
  it('says in one plain line that something newer than the page needs attention, and draws the rest', async () => {
    const newer = [{ kind: 'moon_phase_wrong', tone: 'warn', retrying: true }, { kind: 'job_failing', tone: 'warn', affects: 'tides', failures: 3, since: NOW - HOUR, jobs: ['tide'], reason: 'x' }];
    const items = [...newer, { kind: 'backup_overdue', tone: 'warn', lastBackupAt: null, intervalHours: 24 }] as AttentionItem[];
    server(day({ attention: { items, unavailable: ['moon_phase_wrong' as AttentionItem['kind']], storage: null } }));
    mount('/');
    expect(await screen.findAllByText('Myco needs attention. Refresh this page to see what it is.')).toHaveLength(2);
    expect(screen.getByText('No backup has completed yet')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/undefined|moon|tide/);
  });

  it('names a broken or silent provisioned harness with one plain next action', () => {
    const repair: AttentionItem = { kind: 'harness_needs_repair', tone: 'bad', machineId: 'machine_q3Vb8xRk2LmT7wYz', machineName: 'Ada laptop', harness: 'codex', state: 'trust_required', action: 'Approve Codex in system settings.', since: NOW - HOUR };
    expect(attentionWords(repair, NOW, () => null)).toEqual({ title: 'Codex needs approval on Ada laptop', detail: 'Approve Codex in system settings.', action: null });
    const silent: AttentionItem = { kind: 'harness_capture_silent', tone: 'warn', machineId: repair.machineId, machineName: 'Ada laptop', harness: 'codex', lastCapturedAt: NOW - 2 * HOUR, lastMachineActivityAt: NOW - HOUR };
    const words = attentionWords(silent, NOW, () => null);
    expect(words.title).toBe('Codex stopped appearing on Ada laptop');
    expect(words.detail).toContain('Open Codex there and check its Myco hooks.');
    expect(`${words.title} ${words.detail}`).not.toContain(repair.machineId);
    expect(words.action).toBeNull();
  });

  it('says when a later agent took over today, yesterday, on an older day, or since before the runs it reads', () => {
    const moved = (since: number | null): AttentionItem => ({ kind: 'agent_took_over', tone: 'warn', runnerId: 'rn_laptop', runnerName: 'work-laptop', from: 'claude-code', to: 'codex',
      reason: 'agent_signed_out:claude-code', words: 'Claude Code is signed out there.', since, runs: 3, tasks: ['extract-curate'], payer: 'own', fromLogin: 'Team subscription', toLogin: 'OpenAI API key' });
    const at = (day: number) => new Date(2026, 8, day, 21, 42).getTime();
    expect([at(29), at(28), at(20), null].map((since) => attentionWords(moved(since), new Date(2026, 8, 29, 23, 0).getTime(), () => null).title)).toEqual([
      'Codex took over from Claude Code on work-laptop at 21:42',
      'Codex took over from Claude Code on work-laptop yesterday at 21:42',
      'Codex took over from Claude Code on work-laptop on Sep 20 at 21:42',
      'Codex has taken over from Claude Code on work-laptop',
    ]);
    const { title, detail } = attentionWords({ ...moved(null), to: 'claude-code', toLogin: 'Work key' } as AttentionItem, NOW, () => null, () => 'billed for use');
    expect(title).toBe('Claude Code (Work key) has taken over from Claude Code (Team subscription) on work-laptop');
    expect(detail).toBe('Claude Code is signed out there. Work now uses Work key, billed for use, instead of Team subscription. This is for learning from sessions.');
  });

  it('reads a day parameter, and falls back to today for nothing, garbage or a day to come', () => {
    expect(dayWindow(null, NOW)).toMatchObject({ start: DAY_START, isToday: true, param: '2026-09-29', previous: YESTERDAY });
    expect(dayWindow(YESTERDAY, NOW)).toMatchObject({ start: new Date(2026, 8, 28).getTime(), end: DAY_START, isToday: false });
    for (const bad of ['2026-02-30', 'yesterday', '2026-09-30']) expect(dayWindow(bad, NOW).isToday).toBe(true);
    expect(dayParam(new Date(2026, 0, 5).getTime())).toBe('2026-01-05');
  });

  it('words every kind of "Needs you" item without an id, and gives each a place to act', () => {
    const items: AttentionItem[] = [
      ...ATTENTION.items,
      { kind: 'search_index_behind', tone: 'warn', pendingBlobs: 4, pendingSince: NOW - HOUR, failedUpdates: 0, failingSince: null, lastSuccessAt: NOW - 2 * HOUR },
      { kind: 'transcripts_stopped', tone: 'warn', projectId: P_ATLAS, transcripts: 2, latestAt: NOW, reasons: { parse_error: 2 } },
      { kind: 'runs_held_for_capability', tone: 'warn', capability: 'repository-checkout', runs: 1, since: NOW - HOUR },
      { kind: 'no_worker', tone: 'bad', runs: 4, since: NOW - 2 * HOUR, lastContactAt: NOW - 3 * HOUR },
      { kind: 'schema_mismatch', tone: 'bad', expected: 57, found: 56 },
      { kind: 'backup_overdue', tone: 'warn', lastBackupAt: null, intervalHours: 12 },
      { kind: 'runs_without_audit', tone: 'warn', projectId: P_ATLAS, runs: 2, closed: 9, since: NOW - 2 * HOUR, latestAt: NOW - HOUR, runId: 'run_q3Vb8xRk2LmT7wYz' },
    ];
    const names = new Map(PROJECTS.map((p) => [p.projectId, p.name]));
    for (const item of items) {
      const words = attentionWords(item, NOW, (id) => names.get(id) ?? null);
      const text = `${words.title} ${words.detail} ${words.action?.label ?? ''}`;
      expect({ kind: item.kind, text }).not.toEqual({ kind: item.kind, text: expect.stringMatching(RAW_ID) });
      expect({ kind: item.kind, acts: words.action !== null }).toEqual({ kind: item.kind, acts: item.kind !== 'transcripts_stopped' && item.kind !== 'schema_mismatch' });
      expect(words.title.length).toBeGreaterThan(0);
    }
    expect(attentionWords(items[3]!, NOW, () => null).title).toBe('Search is falling behind');
    const unreadable = attentionWords({ kind: 'unreadable_secrets', tone: 'bad', slots: ['openai'], paused: 'Saves and run reports are paused', action: 'Enter the key again.' }, NOW, () => null);
    expect(unreadable).toMatchObject({ title: 'Saves and run reports are paused', detail: expect.stringMatching(/openai\. Enter the key again\.$/), action: { label: 'Open Connections', to: '/settings/connections#credentials' } });
    for (const reason of ['outside_folders', 'no_remote', 'refused', 'auto_create_off', 'archived'] as const) {
      for (const held of ['held', 'full', 'expired'] as const) {
        const words = repositoryWords(repository({ reason, held }), NOW);
        const text = Object.values(words).join(' ');
        expect({ reason, held, text }).not.toEqual({ reason, held, text: expect.stringMatching(RAW_ID) });
        expect(words.tone).toBe(held === 'held' ? 'warn' : 'bad');
      }
    }
    expect(attentionWords(items[5]!, NOW, () => null).detail).toContain('read the repository');
    expect(attentionWords(items.at(-1)!, NOW, () => null).title).toBe('2 task runs of 9 ended without the agent’s account of its steps');
  });
});


it('describes a coded stored failure on Today without quoting its error', async () => {
  const prose = 'server prose must stay off the page';
  server(day({ work: { ...WORK, timeline: RUNS.map((item) => item.status === 'failed'
    ? { ...item, failure: { source: 'error', code: 'machine_unresponsive', cause: prose } } : item) } }));
  mount(`/p/${P_MYCO}`);
  await waitFor(() => expect(document.body.textContent).toContain('Its time limit passed, so Myco ended it. Whether its machine stopped is not known.'));
  expect(document.body.textContent).not.toContain(prose);
});


describe('dashboard honesty gates', () => {
  it('finding 3: Today names a failed supporting spore read rather than a quiet timeline', async () => {
    server({ ...day({ sessions: { rows: [], cursor: null }, work: { ...WORK, timeline: [] } }), '/api/spores': () => Response.json({ error: 'unavailable' }, { status: 503 }) });
    mount('/');
    await screen.findAllByRole('alert');
    expect(document.querySelector('[data-timeline]')?.textContent ?? document.body.textContent).not.toContain('Nothing happened');
    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0);
  });

  it('finding 3: a failed refresh labels retained capture and attention on desktop and phone', async () => {
    for (const width of [1280, 390]) {
    screenWidth(width);
    let failed = false;
    server({ ...day({ attention: { items: [], unavailable: [] } }),
      '/api/status': () => failed ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json({ capture: CAPTURE, unavailable: [] }),
      '/api/attention': () => failed ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json({ items: [], unavailable: [] }),
    });
    mount('/');
    await screen.findAllByRole('heading', { name: 'Nothing needs you' });
    await screen.findByRole('img', { name: 'Received recently' });
    failed = true;
    await client.refetchQueries({ type: 'active' });
    await screen.findByText('Showing the last successful capture read. Couldn’t refresh it.');
    expect(screen.queryByRole('heading', { name: 'Nothing needs you' })).toBeNull();
    expect(screen.queryByRole('img', { name: 'All clear' })).toBeNull();
    expect(screen.getAllByText('Showing the last successful what needs you read. Couldn’t refresh it.')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0);
    cleanup(); client.clear();
    }
  });

  it('finding 3: a phone labels failed attention refreshes before its retained items are expanded', async () => {
    screenWidth(390);
    let failed = false;
    server({ ...day(), '/api/attention': () => failed
      ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json(ATTENTION) });
    mount('/');
    await screen.findByText('3 things need you');
    failed = true;
    await client.refetchQueries({ type: 'active' });
    const alert = await screen.findByText('Showing the last successful what needs you read. Couldn’t refresh it.');
    expect(alert.closest('[hidden]')).toBeNull();
    expect(alert.closest('[data-state=closed]')).toBeNull();
    expect(screen.queryByText('Last backup was on Sep 1')).toBeNull();
  });

  it('finding 9: a final receipt fourteen minutes old says received, at either side of the boundary', async () => {
    const { recency } = await import('../../packages/myco-server/ui/src/features/today/CapturePanel');
    for (const age of [14 * MINUTE, 15 * MINUTE, 15 * MINUTE + 1]) {
      expect(recency(NOW - age, NOW).live).toBe(false);
      expect(recency(NOW - age, NOW).label).not.toMatch(/sending/i);
    }
    server(day({ sessions: { rows: [session({ sessionId: 'ended', projectId: P_MYCO, endedAt: NOW - 14 * MINUTE, lastReceivedAt: NOW - 14 * MINUTE })], cursor: null }, status: { capture: [{ ...CAPTURE[0]!, lastEventAt: NOW - 14 * MINUTE }], unavailable: [] } }));
    mount('/');
    await screen.findByRole('img', { name: 'Received recently' });
    expect(screen.queryByRole('img', { name: 'Sending now' })).toBeNull();
    expect(document.querySelector('[data-capture]')?.textContent).toContain('14 min ago');
  });
});

it('names the missing repository and opens its connection form', () => {
  expect(attentionWords({ kind: 'repository_missing', tone: 'warn', projectId: P_MYCO }, NOW, () => 'Myco')).toEqual({
    title: 'Connect Myco’s repository so Myco can map its code',
    detail: 'Code map is turned on, but it cannot run until a repository is connected.',
    action: { label: 'Connect repository', to: `/p/${P_MYCO}/settings?connect=repository#repository` },
    decline: { label: 'Turn the code map off', turnOff: { projectId: P_MYCO, capability: 'canopy', done: 'The code map is off for Myco.' } },
  });
});

it('names code work without claiming a code map for a non-map repository requirement', () => {
  const words = attentionWords({ kind: 'repository_missing', tone: 'warn', projectId: P_MYCO, codeMap: false }, NOW, () => 'Myco');
  expect(words.title).toBe('Connect Myco’s repository so Myco can run its code tasks');
  expect(words.detail).toBe('Code tasks are turned on, but they cannot run until a repository is connected.');
});

it('tells an administrator which sign-ins could not save a name without inventing a total', () => {
  const failed = (failures: number) => ({ memberId: `mem_${failures}`, errorClass: 'db', failures, lastFailedAt: NOW - HOUR });
  const stuck = { projectId: 'p', runId: 'run_9', kind: 'instruction', item: 0, failures: 3, error: 'run_body_not_text', since: NOW - 3_600_000 };
  expect(attentionWords({ kind: 'run_body_stuck', tone: 'warn', bodies: [stuck], hasMore: false }, NOW, () => null).title).toBe('Text from a past run can’t be moved to storage');
  expect(attentionWords({ kind: 'run_body_stuck', tone: 'warn', bodies: [stuck], hasMore: false }, NOW, () => null).detail).toContain('run_9');
  expect(attentionWords({ kind: 'run_body_stuck', tone: 'warn', bodies: [stuck, stuck], hasMore: true }, NOW, () => null).title).toBe('More than 2 pieces of text from past runs can’t be moved to storage');
  const one = attentionWords({ kind: 'member_naming_failed', tone: 'warn', members: [failed(3)], hasMore: false }, NOW, () => null);
  expect(one.title).toBe('A member’s name couldn’t be saved');
  expect(one.detail).toContain('3 times');
  expect(one.detail).toContain('sign-in still worked');
  expect(attentionWords({ kind: 'member_naming_failed', tone: 'warn', members: [failed(1), failed(2)], hasMore: false }, NOW, () => null).title).toBe('2 members’ names couldn’t be saved');
  expect(attentionWords({ kind: 'member_naming_failed', tone: 'warn', members: [failed(1), failed(2)], hasMore: true }, NOW, () => null).title).toBe('More than 2 members’ names couldn’t be saved');
});

it('names the Project and remedy and offers the existing hand-start when repository preparation repeatedly fails', async () => {
  const item = { kind: 'repository_preparation_failed', tone: 'warn', projectId: P_MYCO, runId: 'attempt',
    failure: { code: 'access_refused' }, failures: 2, latestAt: NOW - HOUR, retryAt: NOW + HOUR, task: 'canopy-map', backoff: true } as const;
  const words = attentionWords(item, NOW, () => 'Myco');
  expect(words.title).toBe('Repository preparation keeps failing in Myco');
  expect(words.detail).toContain('Check in GitHub that the installation includes it and its requested permissions are approved, then check again.');
  expect(words.detail).toContain('Scheduled retries are slowed down.');
  expect(words.action?.label).toBe('See the last attempt');
  expect(words.detail).toContain('Next retry in 1 hour');
  // With automatic work off nothing retries it, so nothing says it will.
  expect(attentionWords({ ...item, retryAt: null }, NOW, () => 'Myco').detail).not.toMatch(/retr/i);
  expect(words.retryTask).toEqual({ projectId: P_MYCO, task: 'canopy-map' });
  server(day({ attention: { items: [item], unavailable: [] } }));
  mount('/');
  expect((await screen.findAllByRole('button', { name: 'Try now' })).length).toBeGreaterThan(0);
});
