/**
 * Server updates on the dashboard: every word the contract can send has a sentence, an update is asked for and taken
 * back in one place, and an update that holds the server is said once for the page, which then recovers by itself.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { SERVER_UPDATING } from '@goondocks/myco-shared/live-marks';
import { SERVER_UPDATE_RESULTS, SERVER_UPDATE_STATES, SERVER_UPDATE_STEPS, serverUpdateContract, targetedStep, UPDATE_OVERDUE_MS, type ServerUpdateState, type UpdateConflict, type UpdateReason } from '@goondocks/myco-shared/server-update';
import App from '../../packages/myco-server/ui/src/App';
import { releaseAge, reportedReleases } from '../../packages/myco-server/ui/src/features/admin/machines';
import { cancelWords, releaseWords, requestWords, runningJobsWords, updateRefusal, upToDate, waitingLookWords } from '../../packages/myco-server/ui/src/features/admin/health/update-words';
import { serverItemWords, serverUpdateItems } from '../../packages/myco-server/ui/src/features/today/server-items';
import { useAccessActions, useInvitations } from '../../packages/myco-server/ui/src/hooks/use-access';
import { receiveServerUpdate } from '../../packages/myco-server/ui/src/hooks/use-server-update';
import { ApiError } from '../../packages/myco-server/ui/src/lib/api';
import { createQueryClient } from '../../packages/myco-server/ui/src/lib/query-client';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { dashboardMe } from '../helpers/dashboard-permissions';
import { serverUpdate, updateRequest } from '../helpers/server-update';

const NOW = Date.now();
const names = { machine: 'Studio', now: NOW, member: () => 'you' };
const HERE = serverUpdate(NOW);
/** The state as this page decodes it, which is as the shared contract's receiver does. */
const receive = (sent: ServerUpdateState) => {
  const state = receiveServerUpdate(sent);
  expect(state).toEqual(serverUpdateContract.receive.parse(sent));
  return state;
};
/** A last request with any words a server might send. */
const received = (over: Record<string, unknown>) => receive(serverUpdate(NOW, { lastRequest: { ...updateRequest(NOW), ...over } as never })).lastRequest!;
const CODE = /[a-z]_[a-z]/;

describe('an update in words', () => {
  it('gives every state, result and reason its own plain sentence, with the server’s next step', () => {
    const sentences = [
      ...SERVER_UPDATE_STATES.filter((state) => state !== 'settled').map((state) => received({ state })),
      ...SERVER_UPDATE_RESULTS.map((result) => received({ state: result === 'recovery_needed' ? 'accepted' : 'settled', result })),
      ...(Object.keys(SERVER_UPDATE_STEPS) as UpdateReason[]).map((reason) => received({ state: 'settled', result: 'refused', reason, nextStep: SERVER_UPDATE_STEPS[reason] })),
    ].map((request) => ({ request, words: requestWords(request, HERE, names) }));
    for (const { request, words } of sentences) {
      expect(`${words.answer} ${words.title} ${words.detail}`).not.toMatch(CODE);
      if (typeof request.nextStep === 'string') expect(words.detail).toContain(request.nextStep);
    }
    expect(new Set(sentences.map(({ words }) => `${words.title} ${words.detail}`)).size).toBe(sentences.length);
    expect(requestWords(received({}), HERE, names)).toMatchObject({ tone: 'neutral', detail: 'Waiting for Studio, last seen 3 h ago. That machine checks the request when it is next in contact, and finishes any update of its own first. You asked for it 1 min ago.' });
    for (const result of ['failed', 'abandoned', 'recovery_needed']) expect(requestWords(received({ state: 'settled', result, reason: 'update_failed' }), HERE, names).command).toBe('myco server update --target cloudflare');
    expect(requestWords(received({ requestedBy: null }), HERE, names).detail).toContain('Automatic updates asked for it 1 min ago.');
  });

  it('names the server’s own target in every command, and none where the server does not say', () => {
    for (const [target, update] of [['local', 'myco server update --target local'], ['cloudflare', 'myco server update --target cloudflare'], [null, 'myco server update']] as const) {
      const request = { state: 'settled', result: 'failed', reason: 'update_failed', nextStep: targetedStep(SERVER_UPDATE_STEPS.update_failed, target) } as const;
      const state = receive(serverUpdate(NOW, { target, lastRequest: updateRequest(NOW, request) }));
      const words = requestWords(state.lastRequest!, state, names);
      expect(words.command).toBe(update);
      expect(words.detail).toContain(`Run ${update} on the operator machine.`);
      expect(serverItemWords(serverUpdateItems(state, NOW)[0]!).detail).toContain(`Run ${update} on`);
      expect(updateRefusal(new ApiError(409, { error: 'update_conflict', cause: 'no_operator' }), state)).toContain(`Run ${update} on`);
    }
  });

  it('gives a state, result, reason or refusal it does not know a general sentence', () => {
    for (const over of [{ state: 'on_hold' }, { state: 'settled', result: 'half_done' }, { state: 'settled', result: 'failed', reason: 'moon_phase' }]) {
      const words = requestWords(received(over), HERE, names);
      expect(words.detail).toMatch(/this page (?:knows|doesn’t know)/);
      expect(`${words.answer} ${words.title} ${words.detail}`).not.toMatch(CODE);
    }
    expect(updateRefusal(new ApiError(409, { error: 'update_conflict', cause: 'moon_phase' }), HERE)).toBe('The server would not do that now. Look at what is shown now, then try again.');
  });

  it('words every refusal, showing the next step the server sends', () => {
    const causes: Record<UpdateConflict['cause'], true> = {
      manual_update: true, invalid_release: true, wrong_channel: true, invalid_serving_release: true, older_release: true,
      no_operator: true, request_open: true, serving_mismatch: true, not_pending: true, observation_changed: true,
    };
    const said = Object.keys(causes).map((cause) => updateRefusal(new ApiError(409, { error: 'update_conflict', cause, nextStep: 'Do this next.' }), HERE));
    expect(new Set(said).size).toBe(said.length);
    for (const words of said) { expect(words).not.toMatch(CODE); expect(words).toContain('Do this next.'); }
    expect(updateRefusal(new ApiError(503, { error: 'unavailable', reasonCode: SERVER_UPDATING }), HERE)).toBe('That wasn’t saved. You can try it again.');
  });

  it('promises neither a start on a channel the server left nor another try it cannot take', () => {
    const left = requestWords(received({}), { ...HERE, channel: 'stable' }, names);
    expect(left).toMatchObject({ answer: 'Waiting', tone: 'warn' });
    expect(left.detail).toContain('It will refuse this request: the release was asked for on the alpha channel, and the server now follows stable. Cancel it.');
    const newest = { ...HERE, newestRelease: '2.0.0-alpha.45' };
    expect(cancelWords('2.0.0-alpha.45', newest)).toContain('ask for it again while it is the newest');
    expect(cancelWords('2.0.0-alpha.45', { ...newest, automatic: true })).toContain('This means not now');
    expect(cancelWords('2.0.0-alpha.45', HERE)).not.toMatch(/again/);
    expect(cancelWords('2.0.0-alpha.45', { ...newest, manualUpdate: 'By hand.' })).toEndWith('By hand.');
  });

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
    expect(said({ operator: null, newestRelease: null, lastLook: null })).toEqual([`${follows}No machine looks for newer releases.`, false]);
    expect(said({ lastLook: { ...look, at: NOW - 3 * 86_400_000 } })[1], 'a look of days ago').toBe(false);
  });

  it('says for which machine a look waits, and gives the command wherever that machine may not get to it', () => {
    const operator = { ...HERE.operator!, lastSeenAt: NOW - 60_000 };
    const waits = (over: Partial<ServerUpdateState>, asked = NOW - 60_000) => waitingLookWords(receive(serverUpdate(NOW, { operator, lookAskedAt: asked, ...over })), names);
    const command = 'myco server update --target cloudflare', start = 'A look for a new release was asked for 1 min ago and waits for Studio.';
    expect(waitingLookWords(HERE, names)).toBeNull();
    expect(waits({})).toEqual({ detail: `${start} It looks at its next contact.`, command: null });
    expect(waits({ operator: { ...operator, lastSeenAt: NOW - 3_600_000 } })).toEqual({ detail: `${start} That machine is not in contact now. It looks when it next is.`, command });
    expect(waits({ operator: { ...operator, memberRelease: '2.0.0-alpha.43' } })).toEqual({ detail: `${start} It runs Myco 2.0.0-alpha.43, older than this server, so it may not look by itself.`, command });
    expect(waits({ operator: { ...operator, memberRelease: null }, target: 'local' })).toMatchObject({ detail: expect.stringContaining('It has not said which Myco it runs'), command: 'myco server update --target local' });
    expect(waits({}, NOW - UPDATE_OVERDUE_MS - 1)).toMatchObject({ detail: expect.stringContaining('is in contact but has not looked'), command });
    expect(waits({ lastRequest: updateRequest(NOW) })).toEqual({ detail: `${start} It comes after the update that is open.`, command: null });
  });

  it('says what an update does with the jobs that are running, by where the server runs', () => {
    expect([0, 1].map((runningJobs) => runningJobsWords({ target: 'cloudflare', runningJobs }))).toEqual([null, '1 job is running. An update that has to stop it does so at once, and it starts again by itself afterwards.']);
    expect(runningJobsWords({ target: 'local', runningJobs: 2 })).toBe('2 jobs are running. They carry on once the server is back.');
    expect(runningJobsWords(receive(serverUpdate(NOW)))).toBeNull();
  });

  it('needs an administrator when the last request failed or waits for recovery', () => {
    const needs = (over: Record<string, unknown>, release = '2.0.0-alpha.44') => serverUpdateItems(receive(serverUpdate(NOW, { release, lastRequest: { ...updateRequest(NOW), ...over } as never })), NOW).length;
    expect([needs({ state: 'accepted', result: 'recovery_needed' }), needs({ state: 'settled', result: 'failed' })]).toEqual([1, 1]);
    // Serving the release that failed proves no later success; serving a newer one does, except of an update that waits for recovery.
    expect([needs({ state: 'settled', result: 'failed' }, '2.0.0-alpha.45'), needs({ state: 'settled', result: 'failed' }, '2.0.0-alpha.46'), needs({ state: 'accepted', result: 'recovery_needed' }, '2.0.0-alpha.46')]).toEqual([1, 0, 1]);
    expect([needs({}), needs({ state: 'settled', result: 'updated' }), needs({ state: 'settled', result: 'refused' }), serverUpdateItems(serverUpdate(NOW), NOW).length]).toEqual([0, 0, 0, 0]);
  });

  it('says an accepted update may be stuck only once it is overdue, with the command that settles it', () => {
    const at = (age: number) => {
      const state = receive(serverUpdate(NOW, { lastRequest: updateRequest(NOW, { state: 'accepted', acceptedAt: NOW - age }) }));
      return { ...requestWords(state.lastRequest!, state, names), needs: serverUpdateItems(state, NOW).length };
    };
    expect(at(UPDATE_OVERDUE_MS)).toMatchObject({ answer: 'Updating', command: null, needs: 0 });
    expect(at(UPDATE_OVERDUE_MS + 1)).toMatchObject({ answer: 'Possibly stuck', tone: 'warn', command: 'myco server update --target cloudflare', needs: 1 });
  });

  it('calls a machine older only by a release it reported', () => {
    const runner = (version: string | null, state: 'enabled' | 'removed' = 'enabled', connected = false) => ({ version, state, connected });
    const claim = (release: string | null, standing: 'allowed' | 'stopped' = 'allowed') => ({ release, standing });
    // A machine that may no longer write is judged by its runner alone.
    expect(releaseAge(reportedReleases(claim('2.0.0-alpha.9', 'stopped'), [runner('2.0.0-alpha.44')]), '2.0.0-alpha.44')).toBe('current');
    expect(releaseAge(reportedReleases(claim('2.0.0-alpha.9'), []), '2.0.0-alpha.44')).toEqual({ older: '2.0.0-alpha.9' });
    expect(releaseAge(reportedReleases(claim('2.0.0-alpha.44'), [runner('2.0.0-alpha.43')]), '2.0.0-alpha.44')).toEqual({ older: '2.0.0-alpha.43' });
    // The runner in contact says what is installed now; what the machine last captured on is older news.
    expect(releaseAge(reportedReleases(claim('2.0.0-alpha.9'), [runner('2.0.0-alpha.44', 'enabled', true)]), '2.0.0-alpha.44')).toBe('current');
    expect(releaseAge(reportedReleases(claim('2.0.0'), [runner('2.0.0-alpha.43', 'removed')]), '2.0.0-alpha.44')).toBe('current');
    for (const [release, serving] of [[null, '2.0.0'], ['source', '2.0.0'], ['0.0.0-dev', '2.0.0'], ['nonsense', '2.0.0'], ['2.0.0', 'source'], ['2.0.0', undefined]] as const) {
      expect(releaseAge(reportedReleases(claim(release), []), serving)).toBe('unknown');
    }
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
    if (pathname === '/api/recovery/exports') return Response.json({ supported: false, reason: 'no producer here', schedule: { configured: false, latest: null } });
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

  it('asks the server’s machine to look, says the look waits, and shows what it found with Update now', async () => {
    let state = serverUpdate(NOW);
    const { client, asked } = health(() => state, () => { state = { ...state, lookAskedAt: NOW }; return Response.json({ askedAt: NOW }); });
    const updates = await part();
    fireEvent.click(within(updates).getByRole('button', { name: 'Look for a new release' }));
    await within(updates).findByText(/^A look for a new release was asked for just now and waits for the machine that keeps this server up to date\./);
    expect(asked).toContain('POST /api/server/update/look');
    expect(updates.textContent).toContain('myco server update --target cloudflare');
    expect(within(updates).queryByRole('button', { name: 'Look for a new release' })).toBeNull();
    state = { ...state, newestRelease: '2.0.0-alpha.45', lookAskedAt: null, lastLook: { at: NOW, channel: 'alpha', release: '2.0.0-alpha.45' } };
    await client.refetchQueries({ queryKey: ['server-update'] });
    await within(updates).findByText(/looked just now and found 2\.0\.0-alpha\.45\.$/);
    for (const name of ['Update now', 'Look for a new release']) expect(within(updates).getByRole('button', { name })).toBeTruthy();
  });

  it('offers no Update now to a server that cannot update itself, and shows the server’s own sentence', async () => {
    health(() => serverUpdate(NOW, { newestRelease: '2.0.0-alpha.45', manualUpdate: SERVER_UPDATE_STEPS.manual_update }), () => new Response(null, { status: 404 }));
    const updates = await part();
    expect(updates.textContent).toContain(SERVER_UPDATE_STEPS.manual_update);
    for (const name of ['Update now', 'Look for a new release']) expect(within(updates).queryByRole('button', { name })).toBeNull();
    // Its machine could not be read, which is not the same as having no name.
    await within(updates).findByText(/Its name couldn’t be read\./);
    expect(updates.textContent).toContain('Kept up to date by one machine');
    expect(within(updates).getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('says once that the server is updating, keeps every read it had whatever its retry rule, and asks for all of them with one probe', async () => {
    let held: (() => Response) | null = null;
    const { client, asked } = health(() => serverUpdate(NOW), () => new Response(null, { status: 404 }), () => held?.() ?? null);
    const updates = await part();
    const backups = () => client.getQueryState(['recovery', 'exports']);
    await waitFor(() => expect(backups()?.status).toBe('success'));
    held = UPDATING;
    asked.length = 0;
    void client.refetchQueries({ type: 'active' });
    await screen.findByText('The server is updating');
    await waitFor(() => expect(asked.filter((line) => line === 'GET /auth/me').length).toBeGreaterThan(2), { timeout: 4_000 });
    expect(screen.getAllByText('The server is updating')).toHaveLength(1);
    expect(updates.textContent).toContain('This server runs 2.0.0-alpha.44');
    for (const path of ['/api/recovery/exports', '/api/server/update', '/api/work/now']) expect(asked.filter((line) => line === `GET ${path}`)).toHaveLength(1);
    expect(backups()).toMatchObject({ status: 'success', error: null });
    held = null;
    await waitFor(() => expect(screen.queryByText('The server is updating')).toBeNull(), { timeout: 4_000 });
    await waitFor(() => expect(backups()).toMatchObject({ status: 'success', error: null, fetchStatus: 'idle' }));
    // A 503 that does not say so is a fault, shown as itself.
    held = () => Response.json({ error: 'unavailable' }, { status: 503 });
    await client.refetchQueries({ queryKey: ['server-update'] });
    await within(document.querySelector('section#updates') as HTMLElement).findByRole('alert');
    expect(screen.queryByText('The server is updating')).toBeNull();
  }, 15_000);

  it('finishes a change the update refused at once, in the past tense, and never sends it again', async () => {
    let held: (() => Response) | null = null;
    const { asked } = health(() => serverUpdate(NOW, { newestRelease: '2.0.0-alpha.45' }), () => Response.json({ id: 'up_1' }), () => held?.() ?? null);
    const updates = await part();
    await waitFor(() => expect(asked).toContain('GET /api/recovery/exports'));
    held = UPDATING;
    asked.length = 0;
    fireEvent.click(within(updates).getByRole('button', { name: 'Update now' }));
    await within(updates).findByText('That wasn’t saved. You can try it again.');
    expect(within(updates).getByRole('button', { name: 'Update now' }).getAttribute('aria-busy')).not.toBe('true');
    expect(screen.getByText('The server is updating').closest('[role=status]')!.textContent).toContain('myco server update --target local');
    expect(asked).not.toContain('GET /api/recovery/exports');
    held = null;
    await waitFor(() => expect(screen.queryByText('The server is updating')).toBeNull(), { timeout: 4_000 });
    expect(asked.filter((line) => line.startsWith('POST'))).toEqual(['POST /api/server/update']);
    // A read the update never met is read again too, though the same release still answers.
    await waitFor(() => expect(asked).toContain('GET /api/recovery/exports'));
  }, 15_000);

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
  }, 15_000);

  it('shows an update started elsewhere, and reads everything again once another release answers', async () => {
    let state = serverUpdate(NOW);
    const { client, asked } = health(() => state, () => new Response(null, { status: 404 }));
    const updates = await part();
    expect(updates.textContent).toContain('No update has been asked for yet');
    const beat = () => client.refetchQueries({ queryKey: ['work-now'] });
    await beat();
    state = { ...state, lastRequest: updateRequest(NOW, { requestedBy: null }) };
    await beat();
    await within(updates).findByText(/Automatic updates asked for it 1 min ago/);
    asked.length = 0;
    state = { ...state, release: '2.0.0-alpha.45' };
    await beat();
    await within(updates).findByText('This server runs 2.0.0-alpha.45');
    await waitFor(() => expect(asked).toContain('GET /api/recovery/exports'));
  });
});
