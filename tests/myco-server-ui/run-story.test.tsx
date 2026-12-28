/**
 * The run panel tells what a run did: "What happened" as a story with grouped calls, silence and how it ended, each
 * line marked with whose word it rests on; "Did it do what we asked?" from the evidence its task owes; and the other
 * tries of the same piece of work.
 *
 * The search fixture is shaped like the run that started #2149: eight calls in five seconds, then nothing until the
 * time limit, ended as if the machine had stopped responding.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { forgetProject } from '../../packages/myco-server/ui/src/lib/project-memory';
import type { RunCloseEvidence, RunPageRow } from '../../packages/myco-server/ui/src/features/work/wire';
import { ADMIN, MEMBERS, MINUTE, NOW, P, PROJECTS, runDetail, runRow, WEEK_WORK } from '../helpers/work-fixture';
import { TASK_DESCRIPTIONS } from './task-fixture';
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

async function open(runId: string, detail: unknown, taskRuns: (url: URL) => RunPageRow[] = () => []): Promise<HTMLElement> {
  const routes: Record<string, Endpoint> = {
    '/auth/me': () => Response.json(dashboardMe(ADMIN)),
    '/api/projects': () => Response.json(PROJECTS),
    '/api/members': () => Response.json(MEMBERS),
    '/api/attention': () => Response.json({ items: [], unavailable: [] }),
    '/api/tasks': () => Response.json({ tasks: TASK_DESCRIPTIONS }),
    '/api/tasks/names': () => Response.json({ tasks: TASK_DESCRIPTIONS.map(({ task, name }) => ({ task, name })) }),
    '/api/work': () => Response.json(WEEK_WORK),
    [`/api/projects/${P}/runs`]: (url) => Response.json({ rows: taskRuns(url), cursor: null }),
    [`/api/projects/${P}/capabilities`]: () => Response.json({ capabilities: { vault_evolution: true, canopy: true, cortex: true } }),
    [`/api/projects/${P}/runs/${runId}`]: () => Response.json(detail),
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    return routes[url.pathname]?.(url) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[`/p/${P}/work/runs/${runId}`]}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  const panel = await screen.findByTestId('run-panel');
  await within(panel).findByRole('heading', { level: 2 });
  return panel;
}
const verdict = (panel: HTMLElement) => within(panel).getByRole('region', { name: 'Did it do what we asked?' }).querySelector('[data-run-verdict]')!.textContent;

describe('the facts the panel states', () => {
  const searchRun = (id: string, over: Partial<RunPageRow>, reports: Array<{ action: string; summary: string; details: string | null; createdAt: number }> = []) =>
    runDetail(runRow({ id, task: 'embedding-reconcile', harness: null, ...over }), { reports, outcomeEvidence: evidence({ artifactPresent: null }) });

  it('claims Myco agrees only where Myco checked a report of nothing to do, and says the output is there where it checked the output, claiming the work only when the run changed something', async () => {
    const unchecked = await open('run_idle_index', searchRun('run_idle_index', { status: 'completed', result: 'unchanged' }, [
      { action: 'embedding', summary: 'Processed 0 embedding records; settled.', details: null, createdAt: NOW - 61 * MINUTE },
    ]));
    expect(verdict(unchecked)).toContain('Changed nothing');
    expect(verdict(unchecked)).not.toContain('agrees');
    expect(unchecked.querySelector('[data-asked="owed"]')!.textContent).not.toContain('agrees');
    cleanup();

    const current = runDetail(runRow({ id: 'run_map_current', task: 'canopy-map', status: 'completed', result: 'unchanged' }), {
      reports: [{ action: 'map', summary: 'The map is current.', details: null, createdAt: NOW - 61 * MINUTE }],
      outcomeEvidence: evidence({ artifactPresent: true }),
    });
    const map = await open('run_map_current', current);
    expect(verdict(map)).toContain('Changed nothing; the output Myco checks for is there');
    expect(verdict(map)).not.toContain('Did the work');
    expect(verdict(map)).not.toContain('agrees');
    expect(map.querySelector('[data-asked="owed"]')!.textContent).toContain('Report and output both there');
    cleanup();

    const wrote = runDetail(runRow({ id: 'run_map_written', task: 'canopy-map', status: 'completed', result: 'produced' }), {
      reports: [{ action: 'map', summary: 'Updated the map.', details: null, createdAt: NOW - 61 * MINUTE }],
      outcomeEvidence: evidence({ artifactPresent: true }),
    });
    expect(verdict(await open('run_map_written', wrote))).toContain('Did the work, and its output is there');
  });
});
function evidence(over: Partial<RunCloseEvidence> = {}): RunCloseEvidence {
  return { hasReport: true, hasAudit: true, artifactPresent: true, skipSupported: null, targetSessionId: null, ...over };
}
