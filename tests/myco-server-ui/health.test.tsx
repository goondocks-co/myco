import { verdictOf, wellLines, type HealthFacts, type LineState, type WellLine } from '../../packages/myco-server/ui/src/features/admin/health/verdict';
import { openSignal } from '@myco-server-worker/core/signals/answer.js';
import type { StatusResponse } from '../../packages/myco-server/ui/src/lib/api';
/**
 * Health as two questions: whether the server is well, as one verdict over five lines, and what needs an admin, each
 * item with a way to finish it and, where there is one, a way to decline it. The parts that left Health are reached
 * from their old addresses; backups, their restore and the store checks are read where they live now.
 */
import { agentsServer } from '../helpers/agents-list';
import { dashboardMe } from '../helpers/dashboard-permissions';
import { serverUpdate } from '../helpers/server-update';
import { hostedStorage, ROOMY_STORAGE } from '../helpers/storage-answer';
import type { Signal } from '@goondocks/myco-shared/signals';
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';

const NOW = Date.now();
const HOUR = 3_600_000;
const ADMIN = { sub: '583231', login: 'octocat', member: { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin' as const } };
const MEMBER = { sub: '770001', login: 'lin', member: { id: 'mem_Hn5-pC0dJfA9sE_u', label: 'mem_Hn5-pC0dJfA9sE_u', role: 'member' as const } };
const MYCO = 'proj_6d79636f3a3e1c0b8a2f4e7d9c150a11';
const ATLAS = 'proj_a71a5c0e2b9d4f8e6c3a1b7d5e9f0c22';
const PROJECTS = { projects: [
  { projectId: MYCO, name: 'Myco', createdAt: 0, sessionCount: 12, lastActivityAt: NOW - 60_000, archivedAt: null, archivedBy: null },
  { projectId: ATLAS, name: 'Atlas web', createdAt: 0, sessionCount: 3, lastActivityAt: NOW - 86_400_000, archivedAt: NOW - 3_600_000, archivedBy: 'mem_q3Vb8xRk2LmT7wYz' },
] };

const STUDIO_CREDENTIAL = 'mt_4Kp9Qs2Vx7Lm0Zb1';
const BUSY_CREDENTIAL = 'mt_Ws8Yt3Nq6Rc2Hd5E';
const runner = (name: string, display: string, extra: Record<string, unknown> = {}) => ({ runnerDetails: { id: name, name, state: 'enabled', display, lastSeenAt: NOW - 86_400_000, ...extra } });
const STATUS = {
  learning: { line: '2 sessions ready to learn (5 summaries to learn from); 3 turns waiting to be summarized; spent $2.00 of $20.00 in the last 24 hours.', lastCompleted: { at: NOW - 2 * 60_000, reason: 'learned' }, dueSessions: 2, turnsAwaitingCards: 3, state: 'ready', agedOutSessions: 1297 },
  budget: { active: true, reason: null, dailyUsd: 20, automaticUsd: 1.5, manualUsd: 0.5, liveUsd: 0, unconfirmed: null, heldHeads: null, pricedExposure: null, state: 'ready' },
  database: { readable: true },
  schema: { expected: 57, found: 57, matches: true }, target: 'bun',
  capabilities: [{ capability: 'blob-store', label: 'Blobs', present: true, operatorNames: ['MYCO_BLOBS'] }],
  workers: {
    available: true, workersBusy: 1, runsQueued: 2, recentWithinMs: 90_000,
    queue: { observedAt: NOW, count: 2, oldestAt: NOW - 18 * 60000, reasons: [{ reason: 'capacity', count: 2 }], nativeNeedsRunner: false },
    fleet: [runner('homelab-mini', 'Busy'), runner('studio', 'Offline')],
  },
  transcriptBacklog: { transcripts: 3, bytes: 4096, imported: { transcripts: 3, bytes: 4096 } },
  projects: [],
  capture: [
    { machineId: 'ada_5a2d54af', machineName: 'Ada’s studio Mac', member: { id: ADMIN.member.id, label: 'Ada' }, agent: 'claude-code', lastEventAt: NOW - 60_000, projectId: MYCO },
    { machineId: 'mini', machineName: null, member: { id: 'mem_harness', label: 'Myco' }, agent: 'codex', lastEventAt: NOW - 1_000, projectId: ATLAS },
  ],
  unavailable: [],
};
const credential = (id: string, machineId: string, runtimeLabel: string | null, memberId = ADMIN.member.id) => ({
  id, memberId, machineId, runtimeLabel, expiresAt: NOW + 86_400_000, revokedAt: null, revokedBy: null, bytesWritten: 0,
  lineageRoot: id, lineageStartedAt: NOW - 86_400_000, firstUsedAt: null, live: true, purpose: 'person',
});
const LAST_BACKUP = NOW - 28 * 86_400_000;

type Route = (init?: RequestInit) => Response;

const routes = (over: Record<string, Route> = {}): Record<string, Route> => ({
  '/auth/me': () => Response.json(dashboardMe(ADMIN)),
  '/api/projects': () => Response.json(PROJECTS),
  '/api/status': () => Response.json(STATUS),
  '/api/signals': () => Response.json({ items: [openSignal('backup_overdue', { lastBackupAt: LAST_BACKUP, intervalHours: 24 }, NOW)], unavailable: [] }),
  '/api/credentials': () => Response.json({ rows: [credential(STUDIO_CREDENTIAL, 'ada_5a2d54af', 'Ada’s studio Mac'), credential(BUSY_CREDENTIAL, 'lin_9e8f7a6b', 'Lin’s build box', 'mem_Hn5-pC0dJfA9sE_u')], cursor: null }),
  '/api/machines': () => Response.json({ machines: [
    { machineId: 'ada_5a2d54af', name: 'Ada’s studio Mac', live: true, canStop: true, stopReason: null, member: { id: ADMIN.member.id, label: 'Ada', revoked: false }, claimedAt: NOW - 86_400_000, credentialCount: 1, liveCredentialCount: 1, bytesWritten: 0, firstSeenAt: NOW - 86_400_000, standing: 'allowed', stoppedBy: null, capture: [], lastCaptureAt: null },
    { machineId: 'lin_9e8f7a6b', name: 'Lin’s build box', live: true, canStop: true, stopReason: null, member: { id: MEMBER.member.id, label: null, revoked: false }, claimedAt: NOW - 86_400_000, credentialCount: 1, liveCredentialCount: 1, bytesWritten: 0, firstSeenAt: NOW - 86_400_000, standing: 'allowed', stoppedBy: null, capture: [], lastCaptureAt: null },
  ], cursor: null }),
  '/api/recovery/exports': () => Response.json({ supported: false, reason: 'this Deployment runs no hosted recovery producer', schedule: { unreadable: 'not read' } }),
  '/api/work': () => Response.json({ window: { since: 0, until: 0 }, state: 'ready', summary: [], timeline: [], hasMore: false, cursor: null, maps: [], upkeep: { task: 'embedding-reconcile', lastSuccessAt: NOW - 3_600_000, failedInWindow: 2, unrecovered: null } }),
  '/api/maintenance': () => Response.json({ checks: [] }),
  '/api/server/update': () => Response.json(serverUpdate(NOW)),
  '/api/work/now': () => Response.json({ observedAt: NOW, scope: 'deployment', unavailable: [], marks: { runs: 'r', sessions: 's', knowledge: 'k', recovery: 'b', fleet: 'f' }, projects: { read: 1, total: 1, hasMore: false, cursor: null }, runningTotal: 1, runningHasMore: false,
    running: [{ runId: 'run_4f1c9a2e7b', projectId: MYCO, task: 'extract-curate', what: 'Learn from sessions', machine: 'homelab-mini', runnerId: null, heardAt: null, harness: 'codex', model: null, startedAt: NOW - 60_000, step: { words: 'Read session cards', at: NOW - 5_000 } }],
    waiting: [{ key: 'budget', projectId: null, what: 'Automatic work', count: null, why: 'Paused until the rolling 24-hour budget has room: $1.00 of $1.00 spent.', since: null, nextAt: null }],
    needsYou: [{ key: 'sign-in:rn_mini', projectId: null, what: 'homelab-mini can’t sign in to a coding agent', why: 'Sign in to a coding agent on this runner.', at: NOW, runId: null, retryAt: null }] }),
  '/api/settings': () => Response.json({ leaves: [], taskTiers: [], embedding: null, quickJobs: { answeredBy: 'included', offered: ['included'] } }),
  '/api/uncaptured': () => Response.json({ items: [], groups: [], remoteless: [], waiting: { repositories: 0, losing: 0 }, cursor: null }),
  '/api/agents': () => Response.json(agents()),
  '/api/embedding/passed-over': () => Response.json({ state: 'ready', count: 0, sources: [] }),
  '/api/embedding/switch': () => Response.json({ switch: null }),
  '/api/kpis': () => Response.json({
    state: 'ready', windowStart: 1697328000000, windowEnd: 1700006399999, asOf: 1700000000000, metricVersion: 711, windowDays: 30, since: 0, promptsServed: 2, deliveries: { placed: 2, unplaced: 1 }, servedShare: { value: 0.5, sampleSize: 4 }, sporeServeRate: { value: null, sampleSize: 0 }, sessionStartPresent: { value: null, sampleSize: 0 }, callsPerPrompt: { value: null, sampleSize: 0 },
    callsPerPromptByHarness: [], planReadsPerSession: { value: null, sampleSize: 0 }, firstInjectionMs: { value: null, sampleSize: 0 }, promptIdentity: [],
  }),
  ...over,
});

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

function server(table: Record<string, Route>): { asked: string[]; posts: Array<{ path: string; body: unknown }> } {
  const asked: string[] = [];
  const posts: Array<{ path: string; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    asked.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`);
    if (init?.method === 'POST') posts.push({ path: url.pathname, body: init.body ? JSON.parse(String(init.body)) : undefined });
    return table[url.pathname]?.(init) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return { asked, posts };
}

let seen = { pathname: '', search: '', hash: '' };
function Where() {
  const location = useLocation();
  seen = { pathname: location.pathname, search: location.search, hash: location.hash };
  return null;
}

function mount(path = '/status/health', client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /><Where /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
}

const WORK = { running: [{ runId: 'r', projectId: MYCO, task: 'extract-curate' }], waiting: [], needsYou: [], unavailable: [], projects: { read: 2, total: 2, hasMore: false } } as unknown as NonNullable<HealthFacts['work']['data']>;
const PAGED = { projects: { read: 25, total: 40, hasMore: true } };
/** The list as it stands on both runners. */
const agents = (situation: 'working' | 'stopped' = 'working') => agentsServer(situation, { now: NOW, runners: [{ id: 'homelab-mini', name: 'homelab-mini' }, { id: 'studio', name: 'studio' }] }).list();
/** A read that answered and has not failed since. */
const READ = { failed: false, pending: false };
/** The lines Health reads from `STATUS` changed by `over`, with every other fact well unless `facts` says otherwise. */
const linesOf = (over: Partial<StatusResponse> = {}, facts: Partial<HealthFacts> = {}): WellLine[] => wellLines({
  now: NOW, projectName: (id) => (id === MYCO ? 'Myco' : null),
  status: { data: { ...STATUS, ...over } as unknown as StatusResponse, ...READ },
  signals: { data: { items: [], unavailable: [], storage: ROOMY_STORAGE }, ...READ },
  work: { data: WORK, ...READ }, agents: { data: agents(), ...READ }, ...facts,
});
const stateOf = (lines: readonly WellLine[]): Record<string, LineState> => Object.fromEntries(lines.map((line) => [line.key, line.state]));
const verdictFor = async (): Promise<HTMLElement> => {
  const well = await screen.findByRole('region', { name: 'Is the server well?' });
  await waitFor(() => expect(well.querySelector('[data-verdict]')).not.toBeNull());
  return well;
};

describe('Health', () => {
  /** The one runner checks an update of its own, and a run waits for it. */
  const updating = { workers: { ...STATUS.workers, fleet: [runner('homelab-mini', 'Not ready', { readiness: { state: 'waiting', code: 'updating' } })], queue: { ...STATUS.workers.queue, reasons: [{ reason: 'updating', count: 2 }] } } } as unknown as Partial<StatusResponse>;

  it('reads each line to the worst of its facts, failures Myco retries and items that need you included', () => {
    expect(stateOf(linesOf())).toEqual({ sessions: 'yes', learning: 'yes', runners: 'yes', budget: 'yes', database: 'yes' });
    const open = (...items: Signal[]): Partial<HealthFacts> => ({ signals: { data: { items, unavailable: [], storage: ROOMY_STORAGE }, ...READ } });
    const ended = { check: 'integrity', trigger: 'schedule', startedAt: NOW, finishedAt: NOW, errorClass: null, findingCode: null, unfinished: 1, rerunning: false, scheduled: true } as const;
    const work = (data: unknown): Partial<HealthFacts> => ({ work: { data: { ...WORK, ...(data as object) } as never, ...READ } });
    const cases: Array<[string, Partial<StatusResponse>, Partial<HealthFacts>, Record<string, LineState>]> = [
      ['nothing from a person lately', { capture: [STATUS.capture[1]!] } as Partial<StatusResponse>, {}, { sessions: 'unknown' }],
      ['the last receipt two days old', { capture: [{ ...STATUS.capture[0]!, lastEventAt: NOW - 2 * 86_400_000 }] } as Partial<StatusResponse>, {}, { sessions: 'unknown' }],
      ['a transcript that stopped being read', {}, open(openSignal('transcripts_stopped', { projectId: MYCO, transcripts: 1, latestAt: NOW, reasons: {} }, NOW)), { sessions: 'attention' }],
      ['a full database', {}, open(openSignal('storage_filling', { sizeBytes: 500_000_000, limitBytes: 500_000_000, reachesAt: null }, NOW)), { database: 'no' }],
      ['files that cannot be stored', {}, open(openSignal('stored_files_failing', { target: 'bun', reason: 'ENOSPC', since: NOW - 60_000, latestAt: NOW }, NOW)), { sessions: 'no', database: 'attention' }],
      ['a job that reads conversations and keeps failing', {}, open(openSignal('job_failing', { area: 'conversations', jobs: [{ job: 'transcript-parse', reason: 'Error:unknown', failures: 9, since: NOW, latestAt: NOW }] }, NOW)), { sessions: 'repairing' }],
      ['learning counts still building', { learning: { ...STATUS.learning, state: 'building' } } as Partial<StatusResponse>, {}, { learning: 'unknown' }],
      ['a backlog waiting for its schedule, nothing running', {}, work({ running: [], waiting: [{ key: 'b', what: 'Learning', why: 'It starts when the server next checks.' }] }), {}],
      ['due learning no machine has taken', {}, work({ running: [], needsYou: [{ key: `unclaimed:${MYCO}:extract-curate`, what: 'Learning has waited 3 h with no machine taking it', why: 'x' }] }), { learning: 'attention' }],
      ['due learning no machine has taken, before a run was made for it', {}, work({ running: [], needsYou: [{ key: `pulled:${MYCO}:turn-cards`, what: 'Summarize session turns has waited 3 h with no machine taking it', why: 'x' }] }), { learning: 'attention' }],
      ['learning ready somewhere, with Projects this page could not check', { learning: { ...STATUS.learning, readyProjects: 3 } } as Partial<StatusResponse>, work(PAGED), { learning: 'unknown' }],
      ['work queued long, with Projects this page could not check', { learning: { ...STATUS.learning, readyProjects: 0 }, workers: { ...STATUS.workers, queue: { ...STATUS.workers.queue, oldestAt: NOW - 40 * 60_000 } } } as unknown as Partial<StatusResponse>, work(PAGED), { learning: 'unknown' }],
      ['nothing ready or queued long in the Projects this page could not check', { learning: { ...STATUS.learning, readyProjects: 0 } } as Partial<StatusResponse>, work(PAGED), {}],
      ['what Myco is doing only partly read', {}, work({ running: [], unavailable: ['waiting'] }), { learning: 'unknown' }],
      ['what Myco is doing not answered yet', {}, { work: { data: undefined, failed: false, pending: true } }, { learning: 'pending' }],
      ['what needs you not answered yet', {}, { signals: { data: undefined, failed: false, pending: true } }, { sessions: 'pending', learning: 'pending', runners: 'pending', database: 'pending' }],
      ['what needs you read before a refresh that failed', {}, { signals: { data: { items: [], unavailable: [], storage: ROOMY_STORAGE }, failed: true, pending: false } }, { sessions: 'unknown', learning: 'unknown', runners: 'unknown', database: 'unknown' }],
      ['no runner set up, and nothing said to wait for one', { workers: { ...STATUS.workers, fleet: [] } } as unknown as Partial<StatusResponse>, {}, {}],
      ['which agent runners can use read before a refresh that failed', {}, { agents: { data: agents(), failed: true, pending: false } }, { runners: 'unknown' }],
      ['a learning failure Myco is retrying', {}, open(openSignal('outcome_failed', { projectId: MYCO, outcome: 'learn', task: 'extract-curate', failures: 3, since: NOW, latestAt: NOW, runId: 'r', reason: 'The agent reported an error and stopped.', retrying: true, startable: true }, NOW)), { learning: 'repairing' }],
      ['no runner online', { workers: { ...STATUS.workers, fleet: [runner('studio', 'Offline')] } } as unknown as Partial<StatusResponse>, {}, { runners: 'no' }],
      ['an online runner with no agent it can use', {}, { agents: { data: agents('stopped'), ...READ } }, { runners: 'no' }],
      ['work waiting on a rejected key', { workers: { ...STATUS.workers, queue: { ...STATUS.workers.queue, reasons: [{ reason: 'invalid_key', count: 2 }] } } } as unknown as Partial<StatusResponse>, {}, { runners: 'attention' }],
      ['its only runner finishing an update, with work waiting for it', updating, {}, {}],
      ['its only runner finishing an update, before its agents could be read', updating, { agents: { data: { ...agents('stopped'), runners: agents('stopped').runners.map((each) => ({ ...each, standings: each.standings.map((standing) => ({ ...standing, state: 'unknown' as const })) })) }, ...READ } }, {}],
      ['its only runner finishing an update, with no agent it can use', updating, { agents: { data: agents('stopped'), ...READ } }, { runners: 'no' }],
      ['no queue fact', { workers: { ...STATUS.workers, queue: undefined } } as unknown as Partial<StatusResponse>, {}, { runners: 'unknown' }],
      ['the budget reached', { budget: { ...STATUS.budget, automaticUsd: 20 } } as Partial<StatusResponse>, {}, { budget: 'attention' }],
      ['a task held for the budget', { budget: { ...STATUS.budget, heldHeads: [{ projectId: MYCO, runId: 'r', task: 'extract-curate', reason: 'budget_too_small', requiredUsd: 25, quotedAt: NOW }] } } as Partial<StatusResponse>, {}, { budget: 'attention' }],
      ['learning that needs more than the budget, before a run was made for it', { budget: { ...STATUS.budget, refused: { task: 'extract-curate', reason: 'budget_too_small', requiredUsd: 25, quotedAt: NOW } } } as Partial<StatusResponse>, {}, { budget: 'attention' }],
      ['the database not answering', { database: { readable: false } }, {}, { database: 'no' }],
      ['a size limit nobody stated', {}, { signals: { data: { items: [], unavailable: [], storage: hostedStorage(NOW) }, ...READ } }, {}],
      ['no storage reported', { capabilities: [] }, {}, { database: 'unknown' }],
      ['the store checks unread', {}, { signals: { data: { items: [], unavailable: [{ kind: 'store_check', affects: 'database' }], storage: ROOMY_STORAGE }, ...READ } }, { database: 'unknown' }],
      ['an integrity finding', {}, open(openSignal('store_check', { ...ended, state: 'findings' }, NOW)), { database: 'attention' }],
      ['a check that did not finish and runs again by itself', {}, open(openSignal('store_check', { ...ended, state: 'failed' }, NOW)), { database: 'repairing' }],
      ['records one session could not show in full', {}, open(openSignal('records_set_aside', { sessions: 1, invalidJsonRecords: 0, newest: [] }, NOW)), {}],
      ['failed reads', { unavailable: ['capture', 'learning', 'workers', 'budget', 'schema'] }, {}, { sessions: 'failed', learning: 'failed', runners: 'failed', budget: 'failed', database: 'failed' }],
    ];
    for (const [name, over, facts, changed] of cases) {
      expect({ name, states: stateOf(linesOf(over, facts)) }).toEqual({ name, states: { ...stateOf(linesOf()), ...changed } });
    }
    expect(linesOf({ budget: { ...STATUS.budget, active: false, reason: 'turned off' } } as Partial<StatusResponse>)[3]!.answer).toBe('Not applied');
  });

  it('gives No when any line is No, Needs attention when any is unsure, Checking while a read has yet to answer, and Yes only when all are Yes', () => {
    const lines = linesOf();
    const withStates = (...states: LineState[]) => lines.map((line, index) => ({ ...line, state: states[index] ?? 'yes' }));
    for (const [states, verdict] of [
      [[], 'Yes'], [['attention'], 'Needs attention'], [['unknown'], 'Needs attention'], [['failed'], 'Needs attention'],
      [['yes', 'no'], 'No'], [['attention', 'no', 'failed'], 'No'], [['pending'], 'Checking'], [['repairing', 'pending'], 'Repairing'], [['repairing', 'attention'], 'Needs attention'], [['pending', 'attention'], 'Needs attention'], [['pending', 'no'], 'No'],
    ] as const) expect({ states, verdict: verdictOf(withStates(...states)).verdict }).toEqual({ states, verdict });
    expect(verdictOf(withStates('yes', 'yes', 'no', 'attention')).sentence).toBe('Not working: somewhere to run (1 of 2 can work). Needs a look: within budget (yes).');
  });

  it('says on every line that a failed status read failed, never says Yes, and keeps saying so while it reads again', async () => {
    let answered = 0;
    server(routes({ '/api/status': () => (answered++ === 0 ? Response.json({ error: 'unavailable' }, { status: 503 }) : new Promise<Response>(() => undefined) as unknown as Response) }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount('/status/health', client);
    const well = await verdictFor();
    expect(well.querySelector('[data-verdict] p')!.textContent).toBe('Needs attention');
    expect([...well.querySelectorAll('[data-well-state="failed"]')]).toHaveLength(5);
    expect(well.textContent).toContain('Couldn’t read this server’s status just now.');
    void client.refetchQueries({ queryKey: ['status'] });
    await waitFor(() => expect(answered).toBe(2));
    expect([...well.querySelectorAll('[data-well-state="failed"]')]).toHaveLength(5);
  });

  it('turns off, for the item’s project alone, the switch that gates it: an untouched code map, and the switch a failing task runs under', async () => {
    const puts: Array<{ path: string; body: unknown; match: string | null }> = [];
    const put = (capability: string): Route => (init) => {
      puts.push({ path: capability, body: JSON.parse(String(init!.body)), match: new Headers(init!.headers).get('if-match') });
      return Response.json({ applied: true });
    };
    server(routes({
      '/api/signals': () => Response.json({ items: [
        openSignal('repository_missing', { projectId: MYCO, codeMap: true }, NOW),
        openSignal('outcome_failed', { projectId: MYCO, outcome: 'learn', task: 'curate-spores', failures: 2, since: NOW - HOUR, latestAt: NOW, runId: 'run_c19f7a0e55', reason: 'The agent reported an error and stopped.', retrying: false, startable: false }, NOW),
      ], unavailable: [] }),
      '/api/tasks': () => Response.json({ tasks: [{ task: 'extract-curate', capability: 'vault_evolution' }, { task: 'curate-spores', capability: 'spore_curation' }] }),
      [`/api/projects/${MYCO}/capabilities`]: () => Response.json({ capabilities: { canopy: true, vault_evolution: true, spore_curation: true, cortex: true }, settings: { 'curation.daily_cluster_limit': 3 }, revisions: {}, capabilityRevisions: {} }),
      [`/api/projects/${MYCO}/capabilities/canopy`]: put('canopy'),
      [`/api/projects/${MYCO}/capabilities/spore_curation`]: put('spore_curation'),
    }));
    mount();
    const needsYou = await screen.findByRole('region', { name: 'What needs you' });
    for (const [label, done] of [['Turn the code map off', 'The code map is off for Myco.'], ['Turn curate overlapping spores off here', 'Curate overlapping spores is off for Myco.']] as const) {
      const off = await within(needsYou).findByRole('button', { name: label });
      await waitFor(() => expect(off.hasAttribute('disabled')).toBe(false));
      fireEvent.click(off);
      expect(await within(needsYou).findByText(done)).toBeTruthy();
    }
    expect(puts).toEqual([{ path: 'canopy', body: { enabled: false }, match: '0' }, { path: 'spore_curation', body: { enabled: false }, match: '0' }]);
  });

  it('keeps an item read before when a refresh fails, and says it could not be read again, with a retry', async () => {
    let fail = false;
    const finding = openSignal('store_check', { check: 'integrity', state: 'findings', trigger: 'schedule', startedAt: NOW, finishedAt: NOW, errorClass: null, findingCode: 'store_problem', unfinished: 1, rerunning: false, scheduled: false }, NOW);
    server(routes({ '/api/signals': () => (fail ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json({ items: [finding], unavailable: [], storage: ROOMY_STORAGE })) }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount('/status/health', client);
    const needsYou = await screen.findByRole('region', { name: 'What needs you' });
    await within(needsYou).findByText('Integrity check found a problem');
    fail = true;
    await client.refetchQueries({ queryKey: ['signals'] });
    await within(needsYou).findByText('Showing the last successful what needs you read. Couldn’t refresh it.');
    expect(within(needsYou).getByText('Integrity check found a problem')).toBeTruthy();
    expect(within(needsYou).getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(document.querySelector('[data-well-line="database"]')!.textContent).toContain('Couldn’t refresh what needs you just now');
  });
});
