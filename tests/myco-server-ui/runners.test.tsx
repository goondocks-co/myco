import { type FleetQueue } from '@goondocks/myco-shared/runner-fleet';
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { agentsServer } from '../helpers/agents-list';
import { dashboardMe } from '../helpers/dashboard-permissions';
import type { RunnerRow } from '../../packages/myco-server/ui/src/lib/wire';

const originalFetch = globalThis.fetch;
const clients: QueryClient[] = [];
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); globalThis.fetch = originalFetch; });
const NOW = Date.now();
const RUNNER: RunnerRow = { id: 'rn_mini', name: 'homelab-mini', machineId: null, state: 'enabled', connected: true, version: '2.0.0-alpha.2', channel: 'alpha', latestVersion: '2.0.0-alpha.3', updateAvailable: true, lastSeenAt: NOW, lastCheckAt: NOW, offersObservedAt: NOW,
  display: 'Online', revision: 1, createdAt: NOW, createdBy: 'mem_1', removedAt: null, os: 'macOS', arch: 'arm64', readiness: { state: 'ready', reason: 'Reports a signed-in agent; provider access is untested.', observedAt: NOW }, offers: [{ id: 'claude-code', authenticated: true }], capabilities: [], labels: [], preference: null, models: [], lastReason: 'no_work', lastAttempted: null, lastCompleted: null, lastFailed: null,
  lastResult: { fromVersion: '2.0.0-alpha.1', toVersion: '2.0.0-alpha.2', result: 'updated', at: NOW }, blockedVersion: null, updateState: null, updateRequest: null, busy: null };

function mount(role: 'admin' | 'member', initial: RunnerRow = RUNNER,
  options: { rows?: RunnerRow[]; fail?: boolean; route?: string; queue?: FleetQueue; previewName?: string; previewRunnerId?: string; refused?: string; runs?: (cursor: string | null) => unknown } = {}) {
  let runner = initial;
  const writes: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    const path = url.pathname;
    if (path === '/api/runners/rn_mini/runs' && options.runs !== undefined) return Response.json(options.runs(url.searchParams.get('cursor')));
    if (path === '/auth/me') return Response.json(dashboardMe({ sub: '1', login: 'owner', member: { id: 'mem_1', label: 'Chris', role } }));
    if (path === '/api/machines') return Response.json({ machines: [] });
    if (path === '/api/members') return Response.json({ members: [] });
    if (path === '/api/projects') return Response.json({ projects: [] });
    if (path === '/api/status') return Response.json({ schema: { expected: 80, found: 80, matches: true }, capabilities: [], projects: [], workers: { available: true, runsQueued: 0, workersBusy: 0 } });
    if (path === '/api/agents') return Response.json(agentsServer('working', { now: NOW, runners: [{ id: 'rn_mini', name: 'homelab-mini', connected: runner.connected }] }).list());
    if (path.startsWith('/api/machines/')) return Response.json({ machine: null, contactFacts: 'ready' });
    if (path === '/api/runs/hours') return Response.json({ counted: true, window: { name: 'day', since: NOW - 23 * 3_600_000, until: NOW, sliceMs: 3_600_000 }, lanes: [{ runnerId: 'rn_mini', name: 'homelab-mini', hours: [{ hour: NOW, worked: 3, unchanged: 2, failed: 1 }], checkins: [] }] });
    if (path === '/api/runners/removed') return Response.json({ runners: [], cursor: null });
    if (path === '/api/runners') return options.fail ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json({ observedAt: NOW, runners: options.rows ?? [runner], queue: options.queue ?? { observedAt: NOW, count: 0, oldestAt: null, reasons: [], nativeNeedsRunner: false } });
    if (options.refused !== undefined && init?.method === 'POST') return Response.json({ error: options.refused }, { status: 409 });
    if (path === '/api/device/preview') return Response.json({ subject: 'runner', runnerName: options.previewName ?? 'homelab-mini', replacingRunnerId: options.previewRunnerId ?? 'rn_mini', machineName: 'Mini in the office', os: 'macOS', ip: '192.0.2.1', approverIp: '192.0.2.2', ageSeconds: 12, scope: 'runner', expiresAt: NOW + 60000 });
    if (path === '/api/runners/rn_mini/update') {
      writes.push(`${init?.method} ${path}`);
      runner = { ...runner, updateRequest: { id: 'request_1', requestedAt: NOW, clearBlock: true } };
      return Response.json({ requested: true, updateRequest: runner.updateRequest });
    }
    if (init?.method === 'POST' && /^\/api\/runners\/rn_[^/]+\/[a-z-]+$/.test(path)) { writes.push(`${init.method} ${path}`); return Response.json({ changed: true }); }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[options.route ?? '/runners']}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  return writes;
}

const MACHINE = '/settings/people/runners/rn_mini';

describe('a runner’s machine page', () => {
  it('turns the runner off, removes it on its own, and replaces its registration through the device flow', async () => {
    const writes = mount('admin', RUNNER, { route: MACHINE });
    fireEvent.click(await screen.findByRole('switch', { name: 'homelab-mini runs Myco’s work' }));
    await waitFor(() => expect(writes).toContain('POST /api/runners/rn_mini/pause'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove homelab-mini…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove homelab-mini as a runner?' });
    expect(dialog.textContent).toContain('the program on the machine keeps running until you stop it there');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove homelab-mini' }));
    await waitFor(() => expect(writes).toContain('POST /api/runners/rn_mini/remove'));
    expect(writes.filter((write) => write.includes('/api/machines/'))).toEqual([]);
    fireEvent.keyDown(screen.getByRole('button', { name: 'More for homelab-mini' }), { key: 'Enter' });
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Replace its registration' }));
    fireEvent.change(screen.getByLabelText('Device code'), { target: { value: 'BCDF-GHJK' } });
    expect((screen.getByRole('button', { name: 'Approve replacement' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Check machine' }));
    await screen.findByText('Machine: Mini in the office');
    fireEvent.click(screen.getByRole('button', { name: 'Approve replacement' }));
    await waitFor(() => expect(writes).toContain('POST /api/runners/rn_mini/recredential'));
  });

  it('shows a member the runner without any control', async () => {
    mount('member', RUNNER, { route: MACHINE });
    expect(((await screen.findByRole('switch', { name: 'homelab-mini runs Myco’s work' })) as HTMLButtonElement).disabled).toBe(true);
    for (const name of ['Update homelab-mini now', 'Remove homelab-mini…', 'More for homelab-mini']) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('refuses a replacement preview for a different runner', async () => {
    const writes = mount('admin', RUNNER, { route: MACHINE, previewRunnerId: 'rn_other' });
    fireEvent.keyDown(await screen.findByRole('button', { name: 'More for homelab-mini' }), { key: 'Enter' });
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Replace its registration' }));
    fireEvent.change(screen.getByLabelText('Device code'), { target: { value: 'BCDF-GHJK' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check machine' }));
    await screen.findByText(/This request does not match homelab-mini/);
    expect((screen.getByRole('button', { name: 'Approve replacement' }) as HTMLButtonElement).disabled).toBe(true);
    expect(writes).toEqual([]);
  });

});
