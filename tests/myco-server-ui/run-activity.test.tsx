/**
 * A run's "What it did": Myco's calls and the worker's steps in one list, the files it read, the agent's account
 * beside them with its checks, how much of the evidence is known, and each attempt of a reclaimed run.
 *
 * The code-map fixture is shaped like the owner's example that started #1592: a map update that read no sessions,
 * called Myco four times with one failure it corrected, and whose panel said nothing of the files it read.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { forgetProject } from '../../packages/myco-server/ui/src/lib/project-memory';
import { attemptActivity, auditChecks, coverageOf, type Coverage } from '../../packages/myco-server/ui/src/features/work/activity';
import type { RunAttempt, RunAudit, RunStep } from '../../packages/myco-server/ui/src/features/work/wire';
import { ADMIN, MEMBERS, MINUTE, NOW, P, PROJECTS, runDetail, TASK_RUNS, WEEK_WORK } from '../helpers/work-fixture';
import { TASK_DESCRIPTIONS } from './task-fixture';

const RUN = 'run_c19f7a0e55';
const mapRun = TASK_RUNS['canopy-map']![1]!;
const T0 = NOW - 30 * MINUTE;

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

type Endpoint = (url: URL) => Response;

function serve(detail: unknown, extra: Record<string, Endpoint> = {}): URL[] {
  const asked: URL[] = [];
  const routes: Record<string, Endpoint> = {
    '/auth/me': () => Response.json(dashboardMe(ADMIN)),
    '/api/projects': () => Response.json(PROJECTS),
    '/api/members': () => Response.json(MEMBERS),
    '/api/attention': () => Response.json({ items: [], unavailable: [] }),
    '/api/tasks': () => Response.json({ tasks: TASK_DESCRIPTIONS }),
    '/api/tasks/names': () => Response.json({ tasks: TASK_DESCRIPTIONS.map(({ task, name }) => ({ task, name })) }),
    '/api/work': () => Response.json(WEEK_WORK),
    [`/api/projects/${P}/runs`]: () => Response.json({ rows: [], cursor: null }),
    [`/api/projects/${P}/capabilities`]: () => Response.json({ capabilities: { vault_evolution: true, canopy: true, cortex: true } }),
    [`/api/projects/${P}/runs/${RUN}`]: () => Response.json(detail),
    ...extra,
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    asked.push(url);
    return routes[url.pathname]?.(url) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return asked;
}

async function open(detail: unknown, extra: Record<string, Endpoint> = {}): Promise<{ panel: HTMLElement; asked: URL[] }> {
  const asked = serve(detail, extra);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[`/p/${P}/work/runs/${RUN}`]}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  const panel = await screen.findByTestId('run-panel');
  await within(panel).findByRole('heading', { level: 2 });
  return { panel, asked };
}

let seq = 0;
const step = (over: Partial<RunStep> & Pick<RunStep, 'kind' | 'tool'>): RunStep => {
  const at = T0 + (seq + 1) * 1_000;
  return { seq: seq++, callId: `toolu_${seq}`, target: null, outcome: 'ok', exitCode: null, startedAt: at, endedAt: at + 200, ...over };
};
const attempt = (attemptId: string, claimedAt: number, steps: RunStep[] | null, over: Partial<NonNullable<RunAttempt['steps']>> = {}, executor: RunAttempt['executor'] = { kind: 'legacy-worker', memberId: 'mem_1' }): RunAttempt => ({
  attemptId, claimedAt, executor,
  steps: steps === null ? null : { total: steps.length, received: steps.length, overflow: 0, unrecognized: { total: 0, shapes: {} }, ...over },
});
const audit = (over: Partial<RunAudit> = {}): RunAudit => ({
  steps: ['Read the map', 'Read the changed files', 'Saved the map'], examined: [], commands: [], failures: [], reasoning: 'The map matched the source.', omitted: 0, ...over,
});

const complete = (steps: RunStep[]): Coverage => coverageOf(attempt('a', T0, steps), steps.length, true);

describe('a step log longer than a page', () => {
  it('pages all 250 steps without loss and shows the true total', async () => {
    seq = 0;
    const steps = Array.from({ length: 250 }, (_, i) => step({ kind: 'read', tool: 'Read', target: `src/file-${i}.ts` }));
    const latest = attempt('att-long', T0, steps);
    const detail = runDetail(mapRun, {
      run: { task: 'canopy-map' }, attempts: [latest], attemptCount: 1,
      steps: { attemptId: latest.attemptId, rows: steps.slice(0, 200), cursor: 'steps-page-2' },
    });
    const { panel, asked } = await open(detail, {
      [`/api/projects/${P}/runs/${RUN}/steps`]: (url) => Response.json(url.searchParams.get('cursor') === 'steps-page-2'
        ? { attemptId: latest.attemptId, rows: steps.slice(200), cursor: null }
        : { attemptId: latest.attemptId, rows: [], cursor: null }),
    });
    const did = within(panel).getByRole('region', { name: 'What it did' });
    await waitFor(() => expect(did.textContent).toContain('Showing 200 of 250 steps'));
    fireEvent.click(within(did).getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(within(did).getAllByRole('listitem')).toHaveLength(250));
    expect(within(did).queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(did.textContent).toContain('250 steps');
    const shown = within(did).getAllByRole('listitem').map((li) => /src\/file-(\d+)\.ts/.exec(li.textContent ?? '')?.[1]);
    expect(shown).toEqual(steps.map((_, i) => String(i)));
    expect(asked.some((url) => url.pathname.endsWith('/steps') && url.searchParams.get('attempt') === 'att-long' && url.searchParams.get('cursor') === 'steps-page-2' && url.searchParams.get('limit') === '200')).toBe(true);
    expect(within(panel).getByRole('region', { name: 'Files it read' }).textContent).toContain('250 files');
    expect(panel.querySelector('[data-run-summary]')!.textContent).toBe('Read 250 files.');
  });
});

describe('checks of the agent’s account', () => {
  seq = 0;
  const command = step({ kind: 'command', tool: 'Bash', target: 'cd packages/app && npm test' });
  const read = step({ kind: 'read', tool: 'Read', target: '/repo/src/core/runs.ts' });
  const failed = step({ kind: 'command', tool: 'Bash', target: 'git status', outcome: 'error', exitCode: 1 });
  const steps = [command, read, failed];
  const rows = attemptActivity([], steps);

  it('flags a kind of step the account leaves out: commands, files read, failures', () => {
    const checks = auditChecks(audit(), rows, steps, complete(steps));
    expect(checks).toEqual([
      { verdict: 'flag', words: 'The runner saw 2 commands run; the agent’s account lists no commands.' },
      { verdict: 'flag', words: 'The runner saw 1 file read; the agent’s account lists none as examined.' },
      { verdict: 'flag', words: '1 step failed; the agent’s account lists no failures.' },
    ]);
  });
});

describe('evidence that is missing, pending or partial', () => {
  const noRead = /read no files|saw no file reads\.|read nothing|didn’t read any/i;

  it('never says a run read nothing while its step log is partial', async () => {
    seq = 0;
    const steps = [step({ kind: 'command', tool: 'Bash', target: 'ls' })];
    const latest = attempt('att-part', T0, steps, { total: 4, received: 1, overflow: 3 });
    const { panel } = await open(runDetail(mapRun, { run: { task: 'canopy-map' }, attempts: [latest], attemptCount: 1, steps: { attemptId: latest.attemptId, rows: steps, cursor: null } }));
    const files = within(panel).getByRole('region', { name: 'Files it read' });
    expect(files.getAttribute('data-run-files')).toBe('partial');
    expect(files.textContent).toContain('it may have read files');
    expect(panel.textContent).not.toMatch(noRead);
    const did = within(panel).getByRole('region', { name: 'What it did' });
    expect(did.textContent).toContain('1 of the 4 steps the runner saw have arrived.');
    expect(did.textContent).toContain('The runner saw 3 more steps than a step log keeps; they aren’t listed.');
  });
});
