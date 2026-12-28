/**
 * Backups and Upkeep, as an admin reads them under Settings › Advanced: how this server is backed up,
 * automatic recovery in every state it can be in, housekeeping run on demand, and the store's routine checks.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { availableWords, cadenceWords, latestWords, outcomeWords } from '../../packages/myco-server/ui/src/features/admin/health/words';

const ME = { sub: '583231', login: 'octocat', member: { id: 'mem_1', label: 'chris', role: 'admin' as const } };
const PROJECTS = { projects: [{ projectId: 'x', name: 'Project X', createdAt: 0, sessionCount: 2, lastActivityAt: null, archivedAt: null, archivedBy: null }] };
const STATUS = {
  schema: { expected: 57, found: 57, matches: true }, target: 'bun', capabilities: [],
  workers: { available: true, workersBusy: 0, runsQueued: 0, recentWithinMs: 90_000, fleet: [] },
  transcriptBacklog: null, projects: [], capture: [],
};

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

type Route = (init?: RequestInit) => Response;

/** The answers every mount of Health needs; each test overrides what it is about. */
const base: Record<string, Route> = {
  '/auth/me': () => Response.json(dashboardMe(ME)),
  '/api/projects': () => Response.json(PROJECTS),
  '/api/status': () => Response.json(STATUS),
  '/api/attention': () => Response.json({ items: [], unavailable: [] }),
  '/api/maintenance': () => Response.json({ checks: [] }),
  '/api/credentials': () => Response.json({ rows: [], cursor: null }),
  '/api/machines': () => Response.json({ machines: [], cursor: null }),
  '/api/settings': () => Response.json({ leaves: [], taskTiers: [], embedding: null, quickJobs: { answeredBy: 'included', offered: ['included'] } }),
  '/api/embedding/passed-over': () => Response.json({ state: 'ready', count: 0, sources: [] }),
};

function server(routes: Record<string, Route>): { requested: string[] } {
  const requested: string[] = [];
  const all = { ...base, ...routes };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    requested.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    return all[url.pathname]?.(init) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return { requested };
}

/** Settings › Advanced, open at Backups; `/operations` leads to Upkeep. */
function mount(path = '/settings/advanced#backups') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
}

/** Opens a ⋯ menu by its name and answers the menu. */
async function openMenu(name: string | RegExp, scope: HTMLElement = document.body) {
  const trigger = await within(scope).findByRole('button', { name });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  return screen.findByRole('menu');
}

/**
 * What the Deployment's owner is told about automatic recovery. The words
 * matter as much as the state: a complete staging is not a backup an owner
 * can restore from, and Health must never imply it is.
 */
describe('automatic recovery under Backups', () => {
  const RECOVERY = (schedule: Record<string, unknown>) => ({
    supported: true, attempt: schedule.latest === null ? null : 1, stage: 'idle', recoverable: false, schedule,
  });
  const recoveryBase = { supported: true, configured: true, ready: true, intervalHours: 6, dueAt: null, due: false, latest: null, available: { state: 'none' }, idleBecause: null };

  it('offers to forget an earlier export only where the last attempt failed waiting on it, behind a confirm', async () => {
    const failed = (error: string, unsettledExport?: { attempt: number; forgettableAt: number }) => ({
      ...RECOVERY({ ...recoveryBase, latest: { attempt: 4, stage: 'failed', startedAt: Date.parse('2026-09-18T09:00:00.000Z'), failure: error } }),
      attempt: 4, stage: 'failed', error, ...(unsettledExport === undefined ? {} : { unsettledExport }),
    });
    server({ '/api/recovery/exports': () => Response.json(failed('provider_refused')) });
    mount();
    await screen.findByTestId('recovery-latest');
    expect(screen.queryByTestId('recovery-unsettled')).toBeNull();
    cleanup();

    // Reported running too recently: the page says from when, and offers nothing to act on until then.
    server({ '/api/recovery/exports': () => Response.json(failed('export_unsettled', { attempt: 3, forgettableAt: Date.now() + 15 * 60_000 })) });
    mount();
    const waiting = await screen.findByTestId('recovery-unsettled');
    expect(waiting.textContent).toContain('it can be forgotten in 1');
    const early = within(await openMenu('More for automatic recovery', waiting)).getByRole('menuitem', { name: 'Forget the earlier export' });
    expect(early.getAttribute('data-disabled')).not.toBeNull();
    cleanup();

    const seen = server({
      '/api/recovery/exports': () => Response.json(failed('export_unsettled', { attempt: 3, forgettableAt: Date.now() - 1 })),
      '/api/recovery/exports/forget-unsettled': () => Response.json({ forgotten: { attempt: 3, requestedAt: 900 } }),
    });
    mount();
    const offered = await screen.findByTestId('recovery-unsettled');
    expect(offered.textContent).toContain('never said it ended');
    expect(offered.textContent).toContain('long enough to take it as ended');
    fireEvent.click(within(await openMenu('More for automatic recovery', offered)).getByRole('menuitem', { name: 'Forget the earlier export' }));
    const dialog = await screen.findByRole('dialog', { name: 'Forget the earlier export?' });
    // Cancelling sends nothing.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(seen.requested).not.toContain('POST /api/recovery/exports/forget-unsettled');
    fireEvent.click(within(await openMenu('More for automatic recovery', offered)).getByRole('menuitem', { name: 'Forget the earlier export' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Forget the earlier export' }));
    expect((await within(offered).findByText(/attempt 3 requested is forgotten/)).textContent).toContain('the next attempt starts its own');
    expect(seen.requested).toContain('POST /api/recovery/exports/forget-unsettled');
  });

  it('tells an owner a read failed, rather than calling the Deployment unsupported', async () => {
    // A 503 says nothing about whether a producer exists.
    server({ '/api/recovery/exports': () => Response.json({ error: 'unavailable', message: 'the Deployment did not answer' }, { status: 503 }) });
    mount();
    expect((await screen.findByTestId('recovery-unreadable')).textContent).toContain('could not be read');
    expect(screen.queryByTestId('recovery-unavailable')).toBeNull();
  });

  it('never calls a staging recoverable, at any state', () => {
    for (const available of [
      { state: 'none' as const },
      { state: 'incomplete' as const, attempt: 2, stage: 'copy' },
      { state: 'staged' as const, attempt: 2, prefix: 'staging/2', needs: 'an operator materializes this staging into a verified recovery artifact; a staging alone is not one' },
    ]) {
      const words = availableWords(available);
      expect(words).not.toContain('recoverable');
      expect(words.length).toBeGreaterThan(10);
    }
    expect(availableWords({ state: 'staged', attempt: 2, prefix: 'staging/2', needs: 'x' })).toContain('It is not a recovery artifact yet');
    expect(cadenceWords({ ...recoveryBase, supported: false, configured: false } as never, Date.now())).toContain('doesn’t run on this server');
    expect(latestWords({ ...recoveryBase, latest: null } as never)).toContain('No attempt has run yet');
  });
});

it('says how many tables an unfinished check covered and that the rest were not checked', () => {
  const stopped = { state: 'failed', trigger: 'owner', startedAt: 1, finishedAt: 2, errorClass: 'db', findings: [], findingsOmitted: 0, measurements: [],
    progress: { completedTables: 16, totalTables: 400 } } as unknown as Parameters<typeof outcomeWords>[0];
  expect(outcomeWords(stopped, false)).toContain('Checked 16 of 400 tables; the rest were not checked.');
  expect(outcomeWords({ ...stopped, state: 'running', finishedAt: null }, false)).toContain('Checked 16 of 400 tables; the rest were not checked.');
  expect(outcomeWords({ ...stopped, state: 'running', finishedAt: null }, true)).toMatch(/Checked 16 of 400 tables\.$/);
  expect(outcomeWords({ ...stopped, progress: undefined }, false)).not.toContain('tables');
});
