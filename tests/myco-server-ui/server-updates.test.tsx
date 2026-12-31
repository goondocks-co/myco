/**
 * Server updates on the dashboard: every word the contract can send has a sentence, an update is asked for and taken
 * back in one place, and an update that holds the server is said once for the page, which then recovers by itself.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { SERVER_UPDATING } from '@goondocks/myco-shared/live-marks';
import { SERVER_UPDATE_STEPS, serverUpdateContract, type ServerUpdateState } from '@goondocks/myco-shared/server-update';
import App from '../../packages/myco-server/ui/src/App';
import { releaseWords, upToDate } from '../../packages/myco-server/ui/src/features/admin/health/update-words';
import { useAccessActions, useInvitations } from '../../packages/myco-server/ui/src/hooks/use-access';
import { receiveServerUpdate } from '../../packages/myco-server/ui/src/hooks/use-server-update';
import { createQueryClient } from '../../packages/myco-server/ui/src/lib/query-client';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { dashboardMe } from '../helpers/dashboard-permissions';
import { serverUpdate, updateRequest } from '../helpers/server-update';

const NOW = Date.now();
const names = { machine: 'Studio', now: NOW, member: () => 'you' };
/** The state as this page decodes it, which is as the shared contract's receiver does. */
const receive = (sent: ServerUpdateState) => {
  const state = receiveServerUpdate(sent);
  expect(state).toEqual(serverUpdateContract.receive.parse(sent));
  return state;
};

describe('an update in words', () => {
  it('dates every word on what is newest, and calls the server up to date only by a recent look on its channel', () => {
    const said = (over: Partial<ServerUpdateState>) => { const state = receive(serverUpdate(NOW, over)); return [releaseWords(state, names), upToDate(state, NOW)]; };
    const look = { at: NOW - 180_000, channel: 'alpha', release: null } as const, follows = 'It follows the alpha channel. ';
    expect([
      said({}), said({ newestRelease: null, lastLook: look }), said({ newestRelease: null, lastLook: { ...look, release: '2.0.0-alpha.45' } }),
      said({ newestRelease: '2.0.0-alpha.45', lastLook: { ...look, release: '2.0.0-alpha.45' } }),
    ]).toEqual([
      [`${follows}Studio looked 3 h ago and found nothing newer.`, true], [`${follows}Studio looked 3 min ago and found nothing newer.`, true],
      [`${follows}Studio looked 3 min ago and found 2.0.0-alpha.45.`, false],
      [`${follows}2.0.0-alpha.45 is available. Studio looked 3 min ago and found 2.0.0-alpha.45.`, false],
    ]);
    for (const lastLook of [null, undefined]) expect(said({ lastLook })).toEqual([`${follows}When Studio last looked for a newer release isn’t known.`, false]);
    expect(said({ channel: 'beta', newestRelease: null })).toEqual(['It follows the beta channel. Studio last looked 3 h ago, on the alpha channel. What is out on this one isn’t known yet.', false]);
    expect(releaseWords(receive(serverUpdate(NOW, { lastLook: look })), { ...names, machine: 'studio-mini' })).toContain('. studio-mini looked 3 min ago');
    expect(said({ operator: null, newestRelease: null, lastLook: null })).toEqual([`${follows}No machine looks for newer releases.`, false]);
    expect(said({ lastLook: { ...look, at: NOW - 3 * 86_400_000 } })[1], 'a look of days ago').toBe(false);
  });
});

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

const ADMIN = { sub: '1', login: 'ada', member: { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin' as const } };
const UPDATING = () => Response.json({ error: 'unavailable', reasonCode: SERVER_UPDATING, target: 'local' }, { status: 503, headers: { 'retry-after': '1' } });

/** Health over a server whose update state the test holds, answering through `held` while it returns something; `asked` lists what it was sent. */
function health(state: () => ServerUpdateState, post: (path: string, body: unknown) => Response, held: () => Response | null = () => null) {
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input), 'https://s');
    asked.push(`${init?.method ?? 'GET'} ${pathname}`);
    const refused = held();
    if (refused !== null) return refused;
    if (init?.method === 'POST') return post(pathname, JSON.parse(String(init.body)));
    if (pathname === '/auth/me') return Response.json(dashboardMe(ADMIN));
    if (pathname === '/api/server/update') return Response.json(state());
    if (pathname === '/api/work/now') return Response.json({ observedAt: NOW, release: state().release, scope: 'deployment', unavailable: [], running: [], waiting: [], needsYou: [], runningTotal: 0, runningHasMore: false,
      projects: { read: 0, total: 0, hasMore: false, cursor: null }, marks: { runs: 'r', sessions: 's', knowledge: 'k', recovery: 'b', fleet: 'f', attention: 'a', updates: JSON.stringify(state().lastRequest) } });
    if (pathname === '/api/signals') return Response.json({ items: [], unavailable: [], storage: null });
    if (pathname === '/api/projects') return Response.json({ projects: [] });
    if (pathname === '/api/machines') return Response.json({ machines: [], cursor: null });
    if (pathname === '/api/runners') return Response.json({ observedAt: NOW, runners: [], cursor: null });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const client = createQueryClient({ retryDelay: 5 });
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={['/status/health']}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  return { client, asked };
}
const part = () => screen.findByRole('group', { name: 'Server updates' });

describe('Server updates on Health', () => {
  it('asks for the newer release, then takes the waiting request back after saying what cancelling means', async () => {
    let state = serverUpdate(NOW, { newestRelease: '2.0.0-alpha.45', automatic: true, runningJobs: 3 });
    const posts: unknown[] = [];
    health(() => state, (path, body) => {
      posts.push([path, body]);
      state = { ...state, lastRequest: updateRequest(NOW, path.endsWith('/cancel') ? { state: 'cancelled', cancelledAt: NOW, cancelledBy: ADMIN.member.id } : {}) };
      return Response.json({ id: 'up_1' });
    });
    const updates = await part();
    expect(updates.textContent).toContain('2.0.0-alpha.45 is available.');
    expect(updates.textContent).toContain('3 jobs are running. An update that has to stop them does so at once, and they start again by themselves afterwards.');
    fireEvent.click(within(updates).getByRole('button', { name: 'Update now' }));
    await within(updates).findByText(/^Waiting for the machine that keeps this server up to date, last seen 3 h ago\./);
    expect(within(updates).queryByRole('button', { name: 'Update now' })).toBeNull();
    fireEvent.click(within(updates).getByRole('button', { name: 'Cancel' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('This means not now');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel the update' }));
    await within(updates).findByText(/^You cancelled it just now\./);
    expect(posts).toEqual([['/api/server/update', { release: '2.0.0-alpha.45', channel: 'alpha' }], ['/api/server/update/cancel', { id: 'up_1' }]]);
  });

  it('offers no Update now to a server that cannot update itself, and shows the server’s own sentence', async () => {
    health(() => serverUpdate(NOW, { newestRelease: '2.0.0-alpha.45', manualUpdate: SERVER_UPDATE_STEPS.manual_update }), () => new Response(null, { status: 404 }));
    const updates = await part();
    expect(updates.textContent).toContain(SERVER_UPDATE_STEPS.manual_update);
    expect(within(updates).queryByRole('button', { name: 'Update now' })).toBeNull();
  });

  it('gives the command to run once the server’s machine has been out of contact for days, and once only', async () => {
    const operator = serverUpdate(NOW).operator!, command = 'myco server update --target cloudflare';
    const shown = async (over: Partial<ServerUpdateState>) => {
      health(() => serverUpdate(NOW, over), () => new Response(null, { status: 404 }));
      const times = (await part()).textContent!.split(command).length - 1;
      cleanup();
      return times;
    };
    const away = { ...operator, lastSeenAt: NOW - 3 * 86_400_000 };
    expect([await shown({}), await shown({ operator: away }), await shown({ operator: { ...operator, lastSeenAt: null } }), await shown({ operator: away, lookAskedAt: NOW - 60_000 }),
      await shown({ operator: away, lastRequest: updateRequest(NOW, { state: 'accepted', acceptedAt: NOW - 2 * 86_400_000 }) })]).toEqual([0, 1, 1, 1, 1]);
  });

  it('offers neither a look nor an update where the server’s machine leaves requests, and says so of it whatever else is shown', async () => {
    const operator = serverUpdate(NOW).operator!, command = 'myco server update --target cloudflare', accepted = updateRequest(NOW, { state: 'accepted', acceptedAt: NOW - 2 * 86_400_000 });
    const failed = updateRequest(NOW, { state: 'settled', acceptedAt: NOW - 30_000, result: 'failed', reason: 'the update failed', nextStep: 'Try again.', reportedAt: NOW });
    const shown = async (over: Partial<ServerUpdateState>, picksUp: boolean) => {
      health(() => serverUpdate(NOW, { ...over, operator: { ...operator, picksUp } }), () => new Response(null, { status: 404 }));
      const updates = await part(), row = updates.querySelector('[data-list-row="operator"]')!;
      const asks = ['Look for a new release', 'Update now'].filter((name) => within(updates).queryByRole('button', { name }) !== null).length;
      const answer = { about: row.textContent!.replace(command, ''), commands: updates.textContent!.split(command).length - 1, asks };
      cleanup();
      return answer;
    };
    for (const over of [{ newestRelease: '2.0.0-alpha.45' }, { lastRequest: failed }, { lookAskedAt: NOW - 60_000 }, { lastRequest: updateRequest(NOW) }, { lastRequest: accepted, lookAskedAt: NOW - 60_000 }]) {
      const leaves = await shown(over, false);
      expect(leaves).toMatchObject({ commands: 1, asks: 0 });
      expect(leaves.about).not.toBe((await shown(over, true)).about);
    }
  });

  it('says once that the server is updating, keeps every read it had, and asks for all of them with one probe', async () => {
    let held: (() => Response) | null = null;
    const { client, asked } = health(() => serverUpdate(NOW), () => new Response(null, { status: 404 }), () => held?.() ?? null);
    const updates = await part();
    const signals = () => client.getQueryState(['signals', 'server']);
    await waitFor(() => expect(signals()?.status).toBe('success'));
    held = UPDATING;
    asked.length = 0;
    void client.refetchQueries({ type: 'active' });
    await screen.findByText('The server is updating');
    await waitFor(() => expect(asked.filter((line) => line === 'GET /auth/me').length).toBeGreaterThan(2), { timeout: 4_000 });
    expect(screen.getAllByText('The server is updating')).toHaveLength(1);
    expect(updates.textContent).toContain('This server runs 2.0.0-alpha.44');
    for (const path of ['/api/signals', '/api/server/update', '/api/work/now']) expect(asked.filter((line) => line === `GET ${path}`)).toHaveLength(1);
    expect(signals()).toMatchObject({ status: 'success', error: null });
    held = null;
    await waitFor(() => expect(screen.queryByText('The server is updating')).toBeNull(), { timeout: 4_000 });
    await waitFor(() => expect(signals()).toMatchObject({ status: 'success', error: null, fetchStatus: 'idle' }));
    // A 503 that does not say so is a fault, shown as itself.
    held = () => Response.json({ error: 'unavailable' }, { status: 503 });
    await client.refetchQueries({ queryKey: ['server-update'] });
    await within(document.querySelector('section#updates') as HTMLElement).findByRole('alert');
    expect(screen.queryByText('The server is updating')).toBeNull();
  });

  it('finishes a change the update refused at once, in the past tense, and never sends it again', async () => {
    let held: (() => Response) | null = null;
    const { asked } = health(() => serverUpdate(NOW, { newestRelease: '2.0.0-alpha.45' }), () => Response.json({ id: 'up_1' }), () => held?.() ?? null);
    const updates = await part();
    await waitFor(() => expect(asked).toContain('GET /api/signals'));
    held = UPDATING;
    asked.length = 0;
    fireEvent.click(within(updates).getByRole('button', { name: 'Update now' }));
    await within(updates).findByText('That wasn’t saved. You can try it again.');
    expect(within(updates).getByRole('button', { name: 'Update now' }).getAttribute('aria-busy')).not.toBe('true');
    expect(screen.getByText('The server is updating').closest('[role=status]')!.textContent).toContain('myco server update --target local');
    expect(asked).not.toContain('GET /api/signals');
    held = null;
    await waitFor(() => expect(screen.queryByText('The server is updating')).toBeNull(), { timeout: 4_000 });
    expect(asked.filter((line) => line.startsWith('POST'))).toEqual(['POST /api/server/update']);
    // A read the update never met is read again too, though the same release still answers.
    await waitFor(() => expect(asked).toContain('GET /api/signals'));
  });

  it('shows a one-time key and finishes a saved change when an update starts during their refresh', async () => {
    let held = false;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'POST') return held ? UPDATING() : Response.json({ invitations: [] });
      held = true;
      return Response.json({ key: 'once', revoked: true });
    }) as typeof fetch;
    const client = createQueryClient({ retryDelay: 5 });
    const { result } = renderHook(() => ({ read: useInvitations({ enabled: true }), actions: useAccessActions() }),
      { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    for (const change of [() => result.current.actions.mintInvitation.mutateAsync({ ttlMinutes: 5 }), () => result.current.actions.revokeInvitation.mutateAsync('inv_1')]) {
      await waitFor(() => expect(result.current.read.fetchStatus).toBe('idle'), { timeout: 4_000 });
      await act(async () => { expect(await change()).toMatchObject({ key: 'once' }); });
      await waitFor(() => expect(result.current.read.fetchStatus).toBe('fetching'));
      held = false;
    }
    await waitFor(() => expect(result.current.read.fetchStatus).toBe('idle'), { timeout: 4_000 });
  });
});
