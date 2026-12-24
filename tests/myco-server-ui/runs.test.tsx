import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RUN_FAILURE_WORDS } from '@goondocks/myco-shared/run-control';
import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import type { RunHoursAnswer } from '../../packages/myco-server/ui/src/features/runs/RunsPage';
import { dashboardMe } from '../helpers/dashboard-permissions';

const originalFetch = globalThis.fetch;
const clients: QueryClient[] = [];
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); globalThis.fetch = originalFetch; });
const HOUR = 3_600_000;
const UNTIL = Math.floor(Date.now() / HOUR) * HOUR + HOUR;
const SINCE = UNTIL - 24 * HOUR;
const counts = (worked: number, unchanged: number, failed: number) => ({ worked, unchanged, failed });
/** Every hour of the window, oldest first. */
const EVERY_HOUR = Array.from({ length: 24 }, (_, i) => SINCE + i * HOUR);
const HOURS: RunHoursAnswer = {
  window: { name: 'day', since: SINCE, until: UNTIL, sliceMs: HOUR }, counted: true,
  totals: { ...counts(3, 1, 3), waitedMs: 0 },
  lanes: [
    { runnerId: 'rn_mini', name: 'homelab-mini', hours: [{ hour: SINCE, ...counts(3, 1, 2) }, { hour: UNTIL - 3 * HOUR, ...counts(0, 0, 1) }], checkins: EVERY_HOUR },
    { runnerId: 'rn_studio', name: 'studio-m4', hours: [], checkins: EVERY_HOUR.filter((_, i) => i % 2 === 0) },
  ],
  recordedSince: SINCE, waits: [], stillWaiting: [],
  failures: {
    cause: [{ key: 'machine_unresponsive', name: null, runs: 3, prior: 1, slices: Array(24).fill(0), latestHour: UNTIL - 3 * HOUR }],
    runner: [{ key: 'rn_mini', name: 'homelab-mini', runs: 3, prior: 0, slices: Array(24).fill(0), latestHour: UNTIL - 3 * HOUR },
      { key: null, name: null, runs: 1, prior: 0, slices: Array(24).fill(0), latestHour: UNTIL - 3 * HOUR }],
    agent: [], task: [],
  },
};
const RUN = { projectId: 'proj_1', projectName: 'Myco', runId: 'run_1', task: 'embedding-reconcile', result: 'failed', errorCode: 'machine_unresponsive',
  harness: 'claude-code', model: null, runner: { id: 'rn_mini', name: 'homelab-mini' }, completedAt: UNTIL - 3 * HOUR };

function mount(route = '/work/history', finished: (cursor: string | null) => unknown = () => ({ rows: [RUN], cursor: null }), hours: RunHoursAnswer = HOURS) {
  const asked: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'https://s');
    if (url.pathname === '/auth/me') return Response.json(dashboardMe({ sub: '1', login: 'owner', member: { id: 'mem_1', label: 'Chris', role: 'admin' } }));
    if (url.pathname === '/api/runs/hours') return Response.json(hours);
    if (url.pathname === '/api/runs/finished') { asked.push(url.search); return Response.json(finished(url.searchParams.get('cursor'))); }
    if (url.pathname === '/api/projects') return Response.json({ projects: [] });
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[route]}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  return asked;
}

describe('Runs page', () => {
  it('lists stopping attempts as failed with their machine and retry bound', async () => {
    mount('/work/history?outcome=failed', () => ({ rows: [{ ...RUN, result: 'failed', errorCode: 'run_interrupted_repeated' }], cursor: null }), { ...HOURS, totals: { ...counts(0, 0, 1), waitedMs: 0 } });
    expect((await screen.findByText(/1 run finished in the last 24 hours/)).textContent).toContain('1 failed');
    expect(await screen.findByText(/interrupted three times, most recently on homelab-mini/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Failed' })).toBeTruthy();
  });

  it('shows when runs finished per runner with the quiet spells, what is failing with its trend, and every run linked to its panel and runner', async () => {
    mount();
    expect((await screen.findByText(/7 runs finished in the last 24 hours/)).textContent).toBe('7 runs finished in the last 24 hours: 3 worked, 1 changed nothing, 3 failed.');
    const timeline = screen.getByRole('region', { name: 'When runs finished' });
    expect(within(timeline).getByRole('link', { name: 'homelab-mini' }).getAttribute('href')).toBe('/work/runners/rn_mini');
    expect(within(timeline).getByText(/^Nothing finished .*\(20 hours\)$/)).toBeTruthy();

    const failing = screen.getByRole('region', { name: 'What’s failing' });
    const group = within(failing).getByRole('link', { name: new RegExp(RUN_FAILURE_WORDS.machine_unresponsive!.slice(0, 20)) });
    expect(group.textContent).toContain('3 failed runs · Up from 1 the day before');
    expect(group.getAttribute('href')).toBe('/work/history?outcome=failed&cause=machine_unresponsive#runs-all');
    fireEvent.click(within(failing).getByRole('button', { name: 'Runner' }));
    expect(within(failing).getByRole('link', { name: /homelab-mini/ }).textContent).toContain('New: none the day before');
    expect(within(failing).getByRole('link', { name: /No runner/ }).getAttribute('href')).toBe('/work/history?group=runner&outcome=failed&noRunner=1#runs-all');

    const all = screen.getByRole('region', { name: 'All runs' });
    const row = await within(all).findByRole('link', { name: /Update the search index · Myco/ });
    expect(row.getAttribute('href')).toBe('/p/proj_1/work/runs/run_1');
    expect(row.textContent).toContain(`Failed · ${RUN_FAILURE_WORDS.machine_unresponsive}`);
    expect(within(all).getByRole('link', { name: 'homelab-mini' }).getAttribute('href')).toBe('/work/runners/rn_mini');
  });

  it('labels a stored preview and gathers runs that changed nothing into one line per task and project', async () => {
    const quiet = (runId: string, completedAt: number) => ({ ...RUN, runId, result: 'unchanged', errorCode: null, completedAt });
    mount('/work/history', () => ({ rows: [{ ...RUN, runId: 'run_p', dryRun: true, result: 'unchanged', errorCode: null }, quiet('run_2', UNTIL - HOUR), RUN, quiet('run_3', UNTIL - 2 * HOUR)], cursor: null }));
    expect((await screen.findByText('Preview: nothing was changed', { exact: false })).textContent).toContain('Preview: nothing was changed');
    const all = screen.getByRole('region', { name: 'All runs' });
    expect(within(all).getByText('2 search index updates changed nothing · Myco')).toBeTruthy();
    const quietRows = () => all.querySelectorAll('a[href="/p/proj_1/work/runs/run_2"], a[href="/p/proj_1/work/runs/run_3"]').length;
    expect(quietRows()).toBe(0);
    fireEvent.click(within(all).getByRole('button', { name: 'Show them' }));
    expect(quietRows()).toBe(2);
  });

  it('narrows the runs to a failure group and clears the narrowing', async () => {
    const asked = mount('/work/history?outcome=failed&cause=machine_unresponsive');
    const all = await screen.findByRole('region', { name: 'All runs' });
    await waitFor(() => expect(asked.at(-1)).toBe('?window=day&outcome=failed&cause=machine_unresponsive'));
    fireEvent.click(within(all).getByRole('button', { name: /Its time limit passed/ }));
    await waitFor(() => expect(asked.at(-1)).toBe('?window=day&outcome=failed'));
  });

  it('keeps looking when a page checked its share of runs and found none yet', async () => {
    const asked = mount('/work/history?outcome=failed&cause=machine_unresponsive&runner=rn_mini', (cursor) => cursor === null ? { rows: [], cursor: 'next' } : { rows: [RUN], cursor: null });
    fireEvent.click(await screen.findByRole('button', { name: 'Keep looking' }));
    expect((await screen.findByRole('link', { name: /Update the search index · Myco/ })).getAttribute('href')).toBe('/p/proj_1/work/runs/run_1');
    expect(asked.at(-1)).toContain('cursor=next');
  });

  it('shows each runner’s check-ins beneath its runs, a runner that only checked in included', async () => {
    mount();
    const timeline = await screen.findByRole('region', { name: 'When runs finished' });
    expect(within(timeline).getByRole('img', { name: 'homelab-mini checked in during 24 of 24' })).toBeTruthy();
    expect(within(timeline).getByRole('link', { name: 'studio-m4' }).getAttribute('href')).toBe('/work/runners/rn_studio');
    expect(within(timeline).getByRole('img', { name: 'studio-m4 checked in during 12 of 24' })).toBeTruthy();
    expect(within(timeline).getByRole('img', { name: /^studio-m4: 0 worked, 0 changed nothing, 0 failed; nothing finished in 24 of 24$/ })).toBeTruthy();
  });

  /** The 20-hour quiet spell of the fixture, opened. */
  const openSpell = async () => {
    const timeline = await screen.findByRole('region', { name: 'When runs finished' });
    fireEvent.click(within(timeline).getByRole('button', { name: /^Nothing finished .*\(20 hours\)$/ }));
    return within(timeline).getByRole('group', { name: /^Nothing finished .*\(20 hours\)$/ });
  };

  it('reads a quiet spell as normal when nothing waited and runners checked in', async () => {
    mount();
    const spell = await openSpell();
    expect(within(spell).getByText('Looks normal')).toBeTruthy();
    expect(within(spell).getByText('Looks normal: nothing was waiting, 2 runners checked in')).toBeTruthy();
    expect(within(spell).getByText('homelab-mini and studio-m4 checked in.')).toBeTruthy();
  });

  it('reads a quiet spell as worth a look when queued work waited through it, taken or not, or work queued before it still waits', async () => {
    mount('/work/history', undefined, { ...HOURS, waits: [
      { enteredHour: SINCE + 2 * HOUR, leftHour: SINCE + 5 * HOUR, taken: true, waits: 7 },
      { enteredHour: SINCE + 3 * HOUR, leftHour: UNTIL - 3 * HOUR, taken: false, waits: 2 },
      { enteredHour: SINCE, leftHour: SINCE, taken: true, waits: 4 },
    ] });
    const spell = await openSpell();
    expect(within(spell).getByText('Worth a look')).toBeTruthy();
    expect(within(spell).getByText('Worth a look: queued work waited 9 times')).toBeTruthy();
    expect(within(spell).getByText('Queued work waited 9 times during it: a machine took the run 7 times; it left the queue without a machine twice.')).toBeTruthy();
    cleanup();
    mount('/work/history', undefined, { ...HOURS, stillWaiting: [{ since: SINCE + 4 * HOUR, runs: 3 }] });
    const still = await openSpell();
    expect(within(still).getByText('Worth a look: work queued before it ended still waits')).toBeTruthy();
    expect(within(still).getByText('Work queued before it ended still waits: 3 runs queued now.')).toBeTruthy();
  });

  it('reads a quiet spell over a run that waited and expired unclaimed as worth a look, though no machine took it', async () => {
    mount('/work/history', undefined, { ...HOURS, waits: [{ enteredHour: SINCE, leftHour: UNTIL - 2 * HOUR, taken: false, waits: 1 }] });
    const spell = await openSpell();
    expect(within(spell).getByText('Worth a look: queued work waited once')).toBeTruthy();
    expect(within(spell).getByText('Queued work waited once during it: it left the queue without a machine once.')).toBeTruthy();
  });

  it('reads a quiet spell as worth a look when no runner checked in, and gives no reading before check-ins were recorded', async () => {
    mount('/work/history', undefined, { ...HOURS, lanes: HOURS.lanes.map((lane) => ({ ...lane, checkins: lane.checkins.filter((hour) => hour < SINCE + HOUR || hour >= UNTIL - 3 * HOUR) })) });
    expect(within(await openSpell()).getByText('Worth a look: no runner checked in')).toBeTruthy();
    cleanup();
    mount('/work/history', undefined, { ...HOURS, recordedSince: UNTIL - 2 * HOUR });
    const unrecorded = await openSpell();
    expect(within(unrecorded).getByText(/^Not recorded: Myco keeps check-ins and waits from /)).toBeTruthy();
    expect(within(unrecorded).queryByText('Looks normal')).toBeNull();
    expect(within(unrecorded).queryByText('Worth a look')).toBeNull();
  });
});
