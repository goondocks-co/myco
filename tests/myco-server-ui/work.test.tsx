import { dashboardMe } from '../helpers/dashboard-permissions';
import { TASK_DESCRIPTIONS } from './task-fixture';
/**
 * Myco's work: what Myco's own runs came to, grouped by outcome, each failure
 * beside the outcome it belongs to, search upkeep as one line, the cost rail,
 * the filters in the URL, polling only while a run is still to finish, the
 * page across every project, and the Agent runs addresses leading here.
 *
 * The clock is held at a fixed afternoon so every instant sits on the day it names.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { forgetProject } from '../../packages/myco-server/ui/src/lib/project-memory';
import { ADMIN, MEMBERS, NOW, P, PROJECTS, S1, S2, sessionAnswer, TASK_RUNS, taskRunsFor, WEEK_SPORES, WEEK_WORK } from '../helpers/work-fixture';
import type { WorkAnswer } from '../../packages/myco-server/ui/src/features/today/wire';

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

type Routes = Record<string, (url: URL) => Response>;

/** Answers by path from `routes`, else 404, and records every URL asked. */
function server(routes: Routes): URL[] {
  const asked: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    asked.push(url);
    return routes[url.pathname]?.(url) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return asked;
}

const week = (over: { work?: WorkAnswer; who?: unknown; taskRuns?: typeof TASK_RUNS } = {}): Routes => ({
  '/auth/me': () => Response.json(dashboardMe(over.who ?? ADMIN)),
  '/api/projects': () => Response.json(PROJECTS),
  '/api/members': () => Response.json(MEMBERS),
  '/api/tasks': () => Response.json({ tasks: TASK_DESCRIPTIONS }),
  '/api/tasks/names': () => Response.json({ tasks: TASK_DESCRIPTIONS.map(({ task, name }) => ({ task, name })) }),
  '/api/work': () => Response.json(over.work ?? WEEK_WORK),
  '/api/work/now': (url) => Response.json({ observedAt: NOW, scope: url.searchParams.has('project') ? 'project' : 'deployment', unavailable: [], marks: { runs: 'r', sessions: 's', knowledge: 'k', recovery: 'b', fleet: 'f' }, projects: { read: 1, total: 1, hasMore: false, cursor: null }, runningTotal: 1, runningHasMore: false,
    running: [{ runId: 'run_live_now', projectId: P, task: 'canopy-map', what: 'Keep the code map', machine: 'homelab-mini', runnerId: null, heardAt: null, harness: 'claude-code', model: null, startedAt: NOW - 70_000, step: { words: 'Read the code map', at: NOW - 3_000 } }],
    waiting: [{ key: `map:${P}`, projectId: P, what: 'Code map', count: null, why: 'It refreshes every 6 hours. Only after new session material arrives.', since: null, nextAt: NOW + 2 * 3_600_000 }],
    needsYou: [] }),
  '/api/spores': () => Response.json({ spores: WEEK_SPORES, total: WEEK_SPORES.length, maxPage: 200 }),
  [`/api/projects/${P}/runs`]: (url) => Response.json({ rows: (over.taskRuns ?? taskRunsFor(((over.who ?? ADMIN) as typeof ADMIN).member.id))[url.searchParams.get('task') ?? ''] ?? [], cursor: null }),
  [`/api/projects/${P}/capabilities`]: () => Response.json({ capabilities: { vault_evolution: true, canopy: true, cortex: true } }),
  [`/api/projects/${P}/sessions/${S1}`]: () => Response.json(sessionAnswer(S1, 'Search box height made uniform on list pages')),
  [`/api/projects/${P}/sessions/${S2}`]: () => Response.json(sessionAnswer(S2, 'Flaky test port collision fixed')),
});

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

const card = (kind: string) => document.querySelector(`article[data-outcome="${kind}"]`) as HTMLElement;
/** The card once it renders. */
const findCard = (kind: string) => waitFor(() => { const found = card(kind); if (found === null) throw new Error(`no ${kind} card yet`); return found; });
const location = () => screen.getByTestId('location').textContent;

describe('Myco’s work', () => {
  it('surfaces a failed per-task run read with a retry', async () => {
    server({
      ...week(),
      [`/api/projects/${P}/runs`]: (url) => url.searchParams.get('task') === 'canopy-map'
        ? new Response('unavailable', { status: 503 })
        : Response.json({ rows: TASK_RUNS[url.searchParams.get('task') ?? ''] ?? [], cursor: null }),
    });
    mount(`/p/${P}/work`);
    const map = await findCard('map');
    await waitFor(() => expect(map.textContent).toContain('Couldn’t read code map updates.'));
    expect(within(map).getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('says a run’s spores and sessions could not be read, rather than showing none', async () => {
    const unavailable = () => new Response('unavailable', { status: 503 });
    server({ ...week(), '/api/spores': unavailable, [`/api/projects/${P}/sessions/${S1}`]: unavailable, [`/api/projects/${P}/sessions/${S2}`]: unavailable });
    mount(`/p/${P}/work`);
    await waitFor(() => expect(within(card('learn')).getByRole('alert')).toBeTruthy());
    await waitFor(() => expect(within(card('title')).getByRole('alert')).toBeTruthy());
  });
});
