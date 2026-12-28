import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { TaskTiers } from '../../packages/myco-server/ui/src/features/admin/settings/TaskTiers';
import { forgetProject } from '../../packages/myco-server/ui/src/lib/project-memory';
import type { TaskDescription, TaskStartPreview } from '../../packages/myco-server/ui/src/features/tasks/wire';
import { TASK_DESCRIPTIONS } from './task-fixture';
import { ADMIN, MEMBER, P, PROJECTS } from '../helpers/work-fixture';

const originalFetch = globalThis.fetch;
let client: QueryClient;
afterEach(() => { cleanup(); client?.clear(); globalThis.fetch = originalFetch; forgetProject(); });

const description = (index: number): TaskDescription => ({
  task: `task-${index}`, name: `Task from registry ${index}`, description: `Description from registry ${index}`,
  triggers: [`Trigger from registry ${index}`], tools: [`Tool from registry ${index}`], done: [`Done from registry ${index}`],
  budget: { timeoutSeconds: 420 + index, readWindow: { sporePage: 10, sporePreviewChars: 20, sporeBodyChars: 30, sporeFullReads: 40, sessionPage: 50, sessionTitleChars: 60, sessionSummaryChars: 70, sessionLabelChars: 80 } },
  tier: 'high', profiles: [{ harness: 'codex', model: `model-from-registry-${index}`, effort: 'high', note: null }], profileNote: null, availabilityNote: null, startable: false, capability: null,
  promptTemplate: `Exact ask ${index}\n\n  Preserve indentation.\n`, standingRules: `Exact rules ${index}\n\nDo the declared work.\n`,
  templateVariants: [{ name: `Variant ${index}`, prompt: `Exact variant ${index}\n` }],
});
const TASKS = Array.from({ length: 6 }, (_, index) => description(index));

const PREVIEW = (url: URL): TaskStartPreview => ({
  task: url.searchParams.get('task')!, projectId: url.searchParams.get('project')!,
  executions: [{ harness: 'codex', tier: 'high', model: 'gpt-6', effort: 'high', workers: [] }], heldBy: null, workers: 2,
  readiness: url.searchParams.get('task')==='canopy-map' ? { condition: 'has-capture-since-map', met: false } : null,
  live: false, capability: null, allowance: null,
});

function server(tasks = TASKS, options: { member?: boolean; projects?: typeof PROJECTS; failProjects?: boolean; sent?: Array<{ path: string; body: unknown }>; week?: Promise<void>; preview?: Promise<void>; fleetWait?: TaskStartPreview['fleetWait']; startError?: string } = {}) {
  const asked: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'https://s');
    asked.push(url);
    if ((init?.method ?? 'GET') !== 'GET') options.sent?.push({ path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname === '/api/tasks/start') { await options.preview; return Response.json({ ...PREVIEW(url), ...(options.fleetWait === undefined ? {} : { fleetWait: options.fleetWait }) }); }
    if (url.pathname === '/api/harness/dispatch') return Response.json({ runId: 'run_hand0000001', projectId: JSON.parse(String(init!.body)).projectId, queued: true });
    if (url.pathname === '/api/work') { await options.week; } if (url.pathname === '/api/work') return Response.json({ state: 'ready', summary: [], timeline: [], hasMore: false, cursor: null, maps: [], upkeep: { lastSuccessAt: null, unrecovered: null }, totals: null });
    if (url.pathname.endsWith('/capabilities')) return Response.json({ capabilities: { vault_evolution: true, canopy: true, cortex: true } });
    if (url.pathname === '/auth/me') return Response.json(dashboardMe(options.member ? MEMBER : ADMIN));
    if (url.pathname === '/api/projects') return options.failProjects ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json(options.projects ?? PROJECTS);
    if (url.pathname === '/api/settings/agent.tasks') { expect(new Headers(init?.headers).get('if-match')).toBe('5'); tasks[0] = { ...tasks[0]!, tier: 'low', profiles: [{ harness: 'codex', model: 'changed-model', effort: 'low', note: null }] }; return Response.json({ applied: true }); }
    if (url.pathname === '/api/tasks') return Response.json({ tasks });
    if (url.pathname === `/api/projects/${P}/runs`) return Response.json({ rows: [], cursor: null });
    if (url.pathname.endsWith('/runs/run_hand0000001') && options.startError) return Response.json({ run: { status: 'failed', errorCode: 'task_start_failed', error: options.startError } });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return asked;
}
function mount(path: string, settings = false) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (settings) client.setQueryData(['settings'], { leaves: [{ leaf: 'agent.tasks', revision: '5' }] });
  return render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App />{settings && <TaskTiers tiers={[{ task: 'title-summary', name: 'Title and summarize sessions', tier: 'high', source: 'task' }]} />}</MemoryRouter></QueryClientProvider></AppearanceProvider>);
}

describe('starting a task from the Tasks view', () => {
  const startable = TASK_DESCRIPTIONS.filter((task) => task.startable);

  it('starts nothing, and says no spend, until it has read where the run would go and what this week spent', async () => {
    let releaseWeek: () => void = () => undefined;
    let releasePreview: () => void = () => undefined;
    const sent: Array<{ path: string; body: unknown }> = [];
    server(TASK_DESCRIPTIONS, { sent, week: new Promise((resolve) => { releaseWeek = resolve; }), preview: new Promise((resolve) => { releasePreview = resolve; }) });
    mount(`/p/${P}/work/tasks`);
    const mapTask = TASK_DESCRIPTIONS.find((task) => task.task === 'canopy-map')!;
    fireEvent.click(await screen.findByRole('button', { name: `Run now: ${mapTask.name}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Update the code map?' });
    const confirm = within(dialog).getByRole('button', { name: 'Update the code map' });
    expect(confirm.hasAttribute('disabled')).toBe(true);
    expect(dialog.querySelector('[data-spend]')).toBeNull();
    expect(dialog.textContent).not.toContain('finished this week');
    releasePreview();
    await waitFor(() => expect(dialog.querySelector('[data-run-model]')).not.toBeNull());
    // Where it would run is read, but not yet what this week spent: still nothing to start, and no word on how long runs took.
    expect(confirm.hasAttribute('disabled')).toBe(true);
    expect(dialog.textContent).not.toContain('Recent ones took');
    expect(dialog.querySelector('[data-spend]')).toBeNull();
    fireEvent.click(confirm);
    releaseWeek();
    await waitFor(() => expect(dialog.querySelector('[data-spend]')!.textContent).toContain('This spends model tokens.'));
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
    expect(sent).toEqual([]);
  });
});
