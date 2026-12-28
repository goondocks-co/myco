import { dashboardMe } from '../helpers/dashboard-permissions';
import { TASK_DESCRIPTIONS } from './task-fixture';
/**
 * One run of Myco's work in its panel, and starting a task by hand.
 *
 * The panel leads with what came of the run, then what it read and what it
 * produced, with the technical details folded away; a run with no record of
 * its reads says so and never says it read nothing. "Run a task" confirms
 * each task with this week's real spend, is offered to every member, keeps
 * "Start fresh" for an admin, and words every refusal the server can give.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { forgetProject } from '../../packages/myco-server/ui/src/lib/project-memory';
import { ADMIN, HOUR, MEMBER, MEMBERS, MINUTE, NOW, P, PROJECTS, runDetail, S1, S2, sessionAnswer, STUDIO_ID, TASK_RUNS, taskRunsFor, WEEK_SPORES, WEEK_WORK } from '../helpers/work-fixture';
import type { WorkAnswer } from '../../packages/myco-server/ui/src/features/today/wire';
import type { TaskStartPreview } from '../../packages/myco-server/ui/src/features/tasks/wire';
import { RunPanel } from '../../packages/myco-server/ui/src/features/work/RunPanel';

const originalFetch = globalThis.fetch;
let client: QueryClient;

beforeEach(() => { setSystemTime(new Date(NOW)); });
afterEach(() => {
  cleanup();
  client?.clear();
  globalThis.fetch = originalFetch;
  setSystemTime();
  forgetProject();
});

type Endpoint = (url: URL, init?: RequestInit) => Response;
interface Sent { path: string; body: unknown }

function server(routes: Record<string, Endpoint>): { asked: URL[]; sent: Sent[] } {
  const asked: URL[] = [];
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    asked.push(url);
    if ((init?.method ?? 'GET') !== 'GET') sent.push({ path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return routes[url.pathname]?.(url, init) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return { asked, sent };
}

const learning = TASK_RUNS['extract-curate']!;
const mapRuns = TASK_RUNS['canopy-map']!;

/** The learning run Lin started, which recorded reading one session and wrote four spores. */
const READ_AND_WROTE = runDetail(learning[2]!, {
  read: { sessions: [{ sessionId: S2, title: 'Flaky test port collision fixed', readAt: NOW - 5 * HOUR - 7 * MINUTE }], total: 1, recorded: true },
  produced: { spores: { total: 4, items: WEEK_SPORES.slice(2, 6).map((s) => ({ id: s.id, observationType: s.observationType, status: 'active', agentLine: s.agentLine, sessionId: S2, createdAt: s.createdAt, runId: 'run_a2c4e6f801' })) } },
  toolCalls: [{ id: 1, status: 'success', tool: 'myco_run_sessions', op: 'get', recordedAt: NOW, durationMs: 10 }, { id: 2, status: 'success', tool: 'myco_spores', op: 'save', recordedAt: NOW, durationMs: 20 }, { id: 3, status: 'failed', tool: 'myco_spores', op: 'save', recordedAt: NOW, durationMs: 10, failure: { code: 'refused', message: 'no' } }],
  reports: [{ action: 'summary', details: null, summary: 'Saved 4 spores from 1 session.', createdAt: NOW - 5 * HOUR }],
});

/** What the server previews for a task started now: Claude Code would take it, and a member has three of four runs left today. */
const preview = (url: URL, over: Partial<TaskStartPreview> = {}): TaskStartPreview => ({
  task: url.searchParams.get('task')!, projectId: url.searchParams.get('project')!,
  executions: [{ harness: 'claude-code', tier: 'default', model: 'sonnet', effort: 'medium', workers: [{ credentialId: 'mt_studio', machineId: STUDIO_ID, machineName: 'Ada’s studio Mac', member: { id: ADMIN.member.id, label: 'Ada' } }] }], heldBy: null, workers: 1,
  readiness: null, live: false, capability: null, allowance: null, ...over,
});

const routes = (over: { who?: unknown; detail?: Record<string, () => Response>; work?: WorkAnswer; capabilities?: Record<string, boolean>; dispatch?: Endpoint; start?: Partial<TaskStartPreview> } = {}): Record<string, Endpoint> => ({
  '/auth/me': () => Response.json(dashboardMe(over.who ?? ADMIN)),
  '/api/projects': () => Response.json(PROJECTS),
  '/api/members': () => Response.json(MEMBERS),
  '/api/attention': () => Response.json({ items: [], unavailable: [] }),
  '/api/tasks': () => Response.json({ tasks: TASK_DESCRIPTIONS }),
  '/api/tasks/names': () => Response.json({ tasks: TASK_DESCRIPTIONS.map(({ task, name }) => ({ task, name })) }),
  '/api/work': () => Response.json(over.work ?? WEEK_WORK),
  '/api/spores': () => Response.json({ spores: WEEK_SPORES, total: WEEK_SPORES.length, maxPage: 200 }),
  [`/api/projects/${P}/runs`]: (url) => Response.json({ rows: TASK_RUNS[url.searchParams.get('task') ?? ''] ?? [], cursor: null }),
  [`/api/projects/${P}/capabilities`]: () => Response.json({ capabilities: over.capabilities ?? { vault_evolution: true, canopy: true, cortex: true } }),
  [`/api/projects/${P}/sessions/${S1}`]: () => Response.json(sessionAnswer(S1, 'Search box height made uniform on list pages')),
  [`/api/projects/${P}/sessions/${S2}`]: () => Response.json(sessionAnswer(S2, 'Flaky test port collision fixed')),
  [`/api/projects/${P}/runs/run_a2c4e6f801`]: () => Response.json(READ_AND_WROTE),
  ...Object.fromEntries(Object.entries(over.detail ?? {}).map(([path, answer]) => [path, () => answer()])),
  '/api/harness/dispatch': over.dispatch ?? (() => Response.json({ runId: 'run_new0000001', projectId: P, queued: true })),
  '/api/tasks/start': (url) => Response.json(preview(url, { allowance: (over.who ?? ADMIN) === MEMBER ? { perDay: 4, spent: false } : null, ...over.start })),
});

function Location() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}{location.search}</div>;
}

function mount(path: string) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /><Location /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
}

const location = () => screen.getByTestId('location').textContent;
const panel = () => screen.findByTestId('run-panel');

/** Opens "Run a task" and picks one of its tasks, answering the dialog it opens. */
async function startFromMenu(name: RegExp): Promise<HTMLElement> {
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Run a task' }), { key: 'Enter' });
  const menu = await screen.findByRole('menu');
  fireEvent.click(await within(menu).findByRole('menuitem', { name }));
  return settled(await screen.findByRole('dialog'));
}

/** A confirmation once it has read what it would say: nothing can be started before then. */
async function settled(dialog: HTMLElement): Promise<HTMLElement> {
  await waitFor(() => {
    if (dialog.querySelector('[data-capability-off]') !== null || dialog.textContent!.includes('Choose the project to run it in.')) return;
    if (dialog.querySelector('[data-run-on]') === null || dialog.querySelector('[data-spend]') === null) throw new Error('still reading');
  });
  return dialog;
}

describe('running a task by hand', () => {
  it('sends one dispatch however fast the confirming button is clicked', async () => {
    let answer: (value: Response) => void = () => undefined;
    const { sent } = server(routes({ dispatch: () => new Promise<Response>((resolve) => { answer = resolve; }) as unknown as Response }));
    mount(`/p/${P}/work`);
    const dialog = await startFromMenu(/Update the code map/);
    const confirm = within(dialog).getByRole('button', { name: 'Update the code map' });
    // Two clicks in one tick, before the page can render the pending state.
    confirm.click();
    confirm.click();
    await waitFor(() => expect(sent).toHaveLength(1));
    answer(Response.json({ runId: 'run_new0000001', projectId: P, queued: true }));
    await waitFor(() => expect(document.querySelector('[data-started]')).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sent).toHaveLength(1);
  });

  it('offers the same menu across every project, asking which project first, and starts it there', async () => {
    const { sent, asked } = server(routes());
    mount('/work');
    await waitFor(() => expect(document.querySelector('article[data-outcome]')).not.toBeNull());
    expect(screen.queryByRole('button', { name: 'Update now' })).toBeNull();
    const dialog = await startFromMenu(/Update the code map/);
    expect(dialog.querySelector('[data-run-task-project]')!.textContent).toContain('Which project?');
    const confirm = within(dialog).getByRole('button', { name: 'Update the code map' });
    expect(confirm.hasAttribute('disabled')).toBe(true);
    expect(asked.some((url) => url.pathname === '/api/tasks/start')).toBe(false);
    // The project is chosen from the same list the page's scope switcher shows.
    fireEvent.keyDown(within(dialog).getByRole('button', { name: 'Project: Choose a project' }), { key: 'Enter' });
    const list = await screen.findByRole('menu', { name: /^Project: / });
    // Most recent first, then by name; never "All projects": a task runs in one project.
    expect([...list.querySelectorAll('[data-scope-option]')].map((option) => option.textContent)).toEqual([expect.stringContaining('Atlas web'), expect.stringContaining('Myco')]);
    expect(list.querySelector('[data-scope-option="all"]')).toBeNull();
    fireEvent.click(within(list).getAllByRole('menuitemradio').find((item) => item.textContent!.startsWith('Myco'))!);
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Project: Myco' })).toBeTruthy());
    await waitFor(() => expect(dialog.querySelector('[data-run-model]')!.textContent).toBe('Claude Code with Sonnet at medium effort, as a medium job'));
    expect(dialog.getAttribute('aria-describedby')).not.toBeNull();
    expect(document.getElementById(dialog.getAttribute('aria-describedby')!)!.textContent).toMatch(/ in the Myco project\.$/);
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(sent).toEqual([{ path: '/api/harness/dispatch', body: { projectId: P, task: 'canopy-map' } }]));
    const started = await waitFor(() => { const line = document.querySelector('[data-started]'); if (line === null) throw new Error('not yet'); return line as HTMLElement; });
    expect(within(started).getByRole('link', { name: 'Open the run →' }).getAttribute('href')).toBe(`/p/${P}/work/runs/run_new0000001`);
  });
});

describe('one run in its panel', () => {
  it('says a run with no record of its reads has none, never that it read nothing', async () => {
    server(routes({ detail: { [`/api/projects/${P}/runs/run_7d1e2f3a40`]: () => Response.json(runDetail(TASK_RUNS['title-summary']![0]!, {})) } }));
    mount(`/p/${P}/work/runs/run_7d1e2f3a40`);
    const read = await within(await panel()).findByRole('region', { name: 'Sessions it read' });
    expect(read.querySelector('[data-no-record]')!.textContent).toBe('No session reads were recorded. This does not mean it read no sessions.');
  });

  it('names another member’s machine as theirs, never by its name or its id', async () => {
    const linRun = taskRunsFor(MEMBER.member.id)['extract-curate']![2]!;
    server(routes({ who: MEMBER, detail: { [`/api/projects/${P}/runs/run_a2c4e6f801`]: () => Response.json({ ...READ_AND_WROTE, run: { ...READ_AND_WROTE.run, worker: linRun.worker } }) } }));
    mount(`/p/${P}/work/runs/run_a2c4e6f801`);
    const open = await panel();
    await within(open).findByRole('heading', { level: 2 });
    expect(open.querySelector('[data-run-technical]')!.textContent).toContain('Ada’s machine');
    expect(open.textContent).not.toContain('Ada’s studio Mac');
    expect(open.textContent).not.toContain(STUDIO_ID);
  });
});

it('shows the summary of a repository failure, never the worker’s own words, which can carry a credential', async () => {
  const raw = 'worker stderr with a credential';
  const summary = 'Git returned 403 while reading the branch';
  server(routes({ who: MEMBER, detail: { [`/api/projects/${P}/runs/run_5e0b1c2d3f`]: () => Response.json(runDetail(mapRuns[0]!, {
    reports: [], run: { errorCode: 'repository_unprepared', error: raw, repositoryFailure: { code: 'fetch_failed', summary } },
  })) } }));
  mount(`/p/${P}/work/runs/run_5e0b1c2d3f`);
  const open = await panel();
  await waitFor(() => expect(open.querySelector('[data-run-failure]')?.textContent).toContain('Myco couldn’t read the repository.'));
  fireEvent.click(within(open.querySelector<HTMLElement>('[data-run-technical]')!).getByRole('button', { name: /Technical details/ }));
  expect(open.textContent).toContain(summary);
  expect(open.textContent).not.toContain(raw);
});

describe('reviewed run evidence', () => {
  async function openReviewed(over: Parameters<typeof runDetail>[1] = {}) {
    const answer = runDetail(mapRuns[1]!, over);
    server(routes({ detail: { [`/api/projects/${P}/runs/run_c19f7a0e55`]: () => Response.json(answer) } }));
    mount(`/p/${P}/work/runs/run_c19f7a0e55`);
    const open = await panel();
    await within(open).findByRole('heading', { level: 2 });
    return open;
  }
  it('hides a credential-shaped canary in the stored launch prompt', async () => {
    const canary = `sk-proj-${'Q'.repeat(40)}`;
    const budgets = 'Keep max_tokens=4096 and token_budget: 12000; token_limit=8000.';
    const open = await openReviewed({ run: { instruction: `Use this access key: ${canary}\nKeep map entries bounded.\n${budgets}` } });
    fireEvent.click(within(open).getByRole('button', { name: 'Instruction at launch' }));
    expect(open.textContent).not.toContain(canary);
    expect(open.textContent).toContain('Keep map entries bounded.');
    expect(open.textContent).toContain(budgets);
    expect(open.textContent).toContain('Access keys and passwords are hidden.');
  });
});

it('uses the per-run server cancellation decision even when account scope and displayed requester disagree', async () => {
  const live = runDetail(learning[2]!, { run: { status: 'queued', completedAt: null, startedBy: MEMBER.member.id, canCancel: false, cancelReason: 'Run cancellation is unavailable for this account.' } });
  const me = { ...ADMIN, permissions: { runsCancel: { scope: 'all', reason: null } } };
  const { sent } = server(routes({ who: me, detail: { [`/api/projects/${P}/runs/run_a2c4e6f801`]: () => Response.json(live) } }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter><RunPanel projectId={P} runId="run_a2c4e6f801" projectName="Myco" now={NOW} onClose={() => {}} /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  const open = await panel();
  expect(await within(open).findByText('Run cancellation is unavailable for this account.')).toBeTruthy();
  expect(within(open).queryByRole('button', { name: 'Cancel run' })).toBeNull();
  expect(sent).toEqual([]);

  cleanup(); client.clear();
  const accepted = server({ ...routes({ who: { ...MEMBER, permissions: { runsCancel: { scope: 'none', reason: 'Unavailable' } } }, detail: { [`/api/projects/${P}/runs/run_a2c4e6f801`]: () => Response.json({ ...live, run: { ...live.run, status: 'pending', startedBy: 'a-different-member', canCancel: true, cancelReason: null } }) } }), [`/api/projects/${P}/runs/run_a2c4e6f801/cancel`]: () => Response.json({ cancelled: true, runId: live.run.id }) });
  mount(`/p/${P}/work/runs/run_a2c4e6f801`);
  const allowed = await panel();
  expect(await within(allowed).findByText('Starting now')).toBeTruthy();
  fireEvent.click(await within(allowed).findByRole('button', { name: 'Cancel run' }));
  const dialog = await screen.findByRole('dialog', { name: 'Cancel this run?' });
  const beats = () => accepted.asked.filter((url) => url.pathname === '/api/work/now').length;
  const before = beats();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel run' }));
  // The live state is read at once, not on its next turn.
  await waitFor(() => expect(beats()).toBeGreaterThan(before));
  await waitFor(() => expect(accepted.sent).toEqual([{ path: `/api/projects/${P}/runs/run_a2c4e6f801/cancel`, body: undefined }]));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Cancel this run?' })).toBeNull());
});

it('says a cancel it could not confirm, reads the run again, and opens clean the next time', async () => {
  const live = runDetail(learning[2]!, { run: { status: 'queued', completedAt: null, canCancel: true, cancelReason: null } });
  let reads = 0;
  server({ ...routes({ detail: { [`/api/projects/${P}/runs/run_a2c4e6f801`]: () => { reads += 1; return Response.json(live); } } }), [`/api/projects/${P}/runs/run_a2c4e6f801/cancel`]: () => new Response(null, { status: 503 }) });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter><RunPanel projectId={P} runId="run_a2c4e6f801" projectName="Myco" now={NOW} onClose={() => {}} /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  const open = await panel();
  fireEvent.click(await within(open).findByRole('button', { name: 'Cancel run' }));
  let dialog = await screen.findByRole('dialog', { name: 'Cancel this run?' });
  const before = reads;
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel run' }));
  expect((await within(dialog).findByRole('alert')).textContent).toBe('Myco couldn’t confirm whether the run was cancelled. Close this: the page says where the run stands once Myco has read it again.');
  await waitFor(() => expect(reads).toBeGreaterThan(before));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Keep it running' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Cancel this run?' })).toBeNull());
  // Once the run has been read again and is still running, cancelling is offered afresh.
  await waitFor(() => expect((within(open).getByRole('button', { name: 'Cancel run' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(within(await panel()).getByRole('button', { name: 'Cancel run' }));
  dialog = await screen.findByRole('dialog', { name: 'Cancel this run?' });
  expect(within(dialog).queryByRole('alert')).toBeNull();
});
