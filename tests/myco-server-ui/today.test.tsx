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
import { memberLabel } from '../../packages/myco-server/ui/src/lib/member-name';
import type { CaptureRow, TodaySession, TodaySpore, UncapturedGroup, UncapturedRemoteless, UncapturedRootItem, WorkAnswer, WorkRun } from '../../packages/myco-server/ui/src/features/today/wire';
import { openSignal } from '@myco-server-worker/core/signals/answer.js';
import type { SignalsAnswer } from '@goondocks/myco-shared/signals';
import { noWords } from '../../packages/myco-server/ui/src/features/signals/decision-words';
import { machineRows } from './machine-fixtures';
import { RAW_ID } from '../helpers/raw-ids';

// jsdom lays nothing out, so it has no scrollIntoView; Radix's select calls it as it opens.
(window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Tuesday, September 29 2026, 16:00 local. */
const NOW = new Date(2026, 8, 29, 16, 0, 0).getTime();
const DAY_START = new Date(2026, 8, 29).getTime();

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

const SIGNALS: SignalsAnswer = {
  items: [
    openSignal('backup_overdue', { lastBackupAt: NOW - 28 * 24 * HOUR, intervalHours: 24 }, NOW),
    openSignal('outcome_failed', { projectId: P_MYCO, outcome: 'map', task: 'canopy-map', failures: 3, since: NOW - 8 * HOUR, latestAt: NOW - 8 * HOUR, runId: 'run_c19f7a0e55', reason: 'The agent reported an error and stopped.', retrying: false, startable: true }, NOW),
    openSignal('access_key_expiring', { grantId: 'eg_1', projectId: P_GONE, label: null, expiresAt: NOW + 3 * 24 * HOUR }, NOW),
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
const STUDIO_SIGN_IN = { id: 'mt_studio', memberId: ADMIN.member.id, machineId: 'mt_studio_machine', runtimeLabel: 'Ada’s studio Mac', expiresAt: NOW + 24 * HOUR, revokedAt: null, revokedBy: null, bytesWritten: 0, lineageRoot: 'mt_studio', lineageStartedAt: NOW, firstUsedAt: null, live: true, purpose: 'person' as const };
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

const day = (over: Partial<Record<'sessions' | 'spores' | 'work' | 'signals' | 'status' | 'uncaptured', unknown>> = {}, who: unknown = ADMIN): Routes => ({
  '/auth/me': () => Response.json(dashboardMe(who)),
  '/api/setup': () => Response.json({ scope: 'deployment', complete: true, completedAt: 1 }),
  '/api/projects': () => Response.json({ projects: PROJECTS }),
  '/api/sessions': () => Response.json(over.sessions ?? { rows: SESSIONS, cursor: null }),
  '/api/spores': () => Response.json(over.spores ?? { spores: SPORES, total: SPORES.length, maxPage: 200 }),
  '/api/work': () => Response.json(over.work ?? WORK),
  '/api/signals': () => Response.json(over.signals ?? SIGNALS),
  '/api/signals/mine': () => Response.json({ items: [], unavailable: [] }),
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

describe('Today', () => {
  it('says the day held more than it read instead of calling it quiet', async () => {
    let pages = 0;
    server({ ...day({ work: { ...WORK, timeline: [] }, spores: { spores: [], total: 0 } }), '/api/sessions': () => { pages += 1; return Response.json({ rows: [], cursor: `c${pages}` }); } });
    mount('/');
    expect(await screen.findByText('This day held more than the timeline lists; the newest are shown.')).toBeTruthy();
    expect(screen.queryByText('Nothing today')).toBeNull();
    expect(pages).toBe(5);
  });

  it('lists a repository Myco isn\'t capturing yet beside the rest, with why, what its machine keeps, and a way to connect it', async () => {
    screenWidth(1280);
    const posts: { path: string; body: unknown }[] = [];
    let waiting = [repository(), repository({ machineId: 'mt_buildbox_mach', machineName: null, rootKey: 'ffeeddccbbaa9988', label: 'notes', remote: 'github.com/acme/notes', held: 'full', misses: 1, lastSeenAt: NOW - 20 * MINUTE })];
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
    expect(notes!.textContent).toContain('It’s outside the folders your machine captures.');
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

  it('asks where the sessions of a repository with no folder left go, and offers no folder to stop asking about', async () => {
    screenWidth(1280);
    server({ ...day(), '/api/uncaptured': () => Response.json(waitingOn([repository({ reason: 'folder_gone' })])) });
    mount('/');
    const row = await present('[data-repository]');
    expect(row.textContent).toContain('3 sessions of widget have no project to go to');
    expect(row.textContent).toContain('keeps them for 90 days');
    expect(within(row).queryByRole('button', { name: /Never ask about a folder/ })).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: 'Connect widget' }));
    expect((await screen.findByRole('dialog', { name: 'Connect widget' })).textContent).toContain('sends the sessions it has been holding');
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

  it('lists the folders with no git remote as one on their machine’s page, shows where each lies when asked, and ends them with one choice', async () => {
    screenWidth(1280);
    const [studio] = machineRows([STUDIO_SIGN_IN]);
    const bodies: unknown[] = [];
    let answer = { ...waitingOn(IN_CLAUDE), groups: [CLAUDE], remoteless: [REMOTELESS] }, refuse = true;
    server({
      ...day(),
      '/api/uncaptured': () => Response.json(answer),
      '/api/machines/mt_studio_machine': () => Response.json({ machine: studio, contactFacts: 'ready' }),
      '/api/machines/mt_studio_machine/settings': () => Response.json({ machineId: studio!.machineId, leaves: [] }),
      '/api/uncaptured/mt_studio_machine/e1/dismiss': (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        if (refuse) { refuse = false; return Response.json({ error: 'bad_request', reason: 'words the dashboard never matches' }, { status: 400 }); }
        answer = waitingOn();
        return Response.json({ dismissed: true, machineId: 'mt_studio_machine', rootKey: 'e1', folder: null });
      },
    });
    mount('/settings/people/machines/mt_studio_machine');
    const row = await present('[data-remoteless]');
    expect(row.textContent).toContain('3 folders with no git remote on Ada’s studio Mac');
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
});

describe('dashboard honesty gates', () => {
  it('Today names a failed supporting spore read rather than a quiet timeline', async () => {
    server({ ...day({ sessions: { rows: [], cursor: null }, work: { ...WORK, timeline: [] } }), '/api/spores': () => Response.json({ error: 'unavailable' }, { status: 503 }) });
    mount('/');
    await screen.findAllByRole('alert');
    expect(document.querySelector('[data-timeline]')?.textContent ?? document.body.textContent).not.toContain('Nothing happened');
    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0);
  });

  it('asks a member about their own machine alone, and sends what they decide to that machine', async () => {
    screenWidth(1280);
    const broken = openSignal('harness_needs_repair', { memberId: MEMBER.member.id, machineId: 'mt_buildbox_mach', machineName: 'Build box', harness: 'codex', state: 'binary_missing', action: 'Run myco setup.', since: NOW - HOUR }, NOW);
    let items = [broken];
    const decided: unknown[] = [];
    const asked = server({ ...day({}, MEMBER),
      '/api/signals/mine': () => Response.json({ items, unavailable: [] }),
      '/api/machines/mt_buildbox_mach/signals/decisions': (_url, init) => { decided.push(JSON.parse(String(init!.body))); items = []; return Response.json({ id: 'd1' }); },
    });
    mount('/');
    const panel = within(await present('[data-needs-you]')), leave = noWords(broken)[0]!;
    fireEvent.click(await panel.findByRole('button', { name: 'No, thanks' }));
    fireEvent.click(panel.getByRole('button', { name: leave.label }));
    await waitFor(() => expect(document.querySelector('[data-needs-you]')).toBeNull());
    expect(decided).toEqual([{ kind: broken.kind, key: broken.key, seen: broken.seen, choice: 'leave' }]);
    expect(asked.map(({ pathname }) => pathname)).not.toContain('/api/signals');
  });

  it('says that a machine could not be checked, to its member on Today and on its own page, until it could', async () => {
    screenWidth(1280);
    const [studio] = machineRows([STUDIO_SIGN_IN]);
    let unavailable: SignalsAnswer['unavailable'] = [{ kind: 'harness_needs_repair', affects: 'sessions' }];
    const answer = () => Response.json({ items: [], unavailable });
    server({ ...day({}, MEMBER), '/api/signals/mine': answer });
    mount('/');
    const panel = within(await present('[data-needs-you]'));
    unavailable = [];
    fireEvent.click(await panel.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(document.querySelector('[data-needs-you]')).toBeNull());
    cleanup();
    client.clear();

    unavailable = [{ kind: 'harness_needs_repair', affects: 'sessions' }];
    const harnesses = [{ machineId: studio!.machineId, machineName: 'studio', id: 'codex', provisioned: true, state: 'binary_missing', action: 'Run myco setup.' }];
    server({ ...day({ status: { capture: CAPTURE, harnesses, unavailable: [], projects: [], workers: { available: true, workersBusy: 0, runsQueued: 0, recentWithinMs: 0, fleet: [] } } }), '/api/signals': answer,
      '/api/machines/mt_studio_machine': () => Response.json({ machine: studio, contactFacts: 'ready' }),
      '/api/machines/mt_studio_machine/settings': () => Response.json({ machineId: studio!.machineId, leaves: [] }) });
    mount('/settings/people/machines/mt_studio_machine');
    const agents = within(await present('[data-setting="machine-agents"]'));
    const again = await agents.findByRole('button', { name: 'Check again' });
    expect(agents.queryByText('All set up')).toBeNull();
    unavailable = [];
    fireEvent.click(again);
    await agents.findByText('All set up');
  });

  it('a failed refresh labels retained capture and attention on desktop and phone', async () => {
    for (const width of [1280, 390]) {
    screenWidth(width);
    let failed = false;
    server({ ...day({ signals: { items: [], unavailable: [] } }),
      '/api/status': () => failed ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json({ capture: CAPTURE, unavailable: [] }),
      '/api/signals': () => failed ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json({ items: [], unavailable: [] }),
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
});
