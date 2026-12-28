import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { afterEach, expect, it } from 'bun:test';
import { type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LinkPage } from '../../packages/myco-server/ui/src/pages/Link';
import { MachineSettingsDialog } from '../../packages/myco-server/ui/src/features/admin/people/MachineSettingsDialog';
import { SessionPage } from '../../packages/myco-server/ui/src/features/sessions/SessionPage';
import { SessionsPage } from '../../packages/myco-server/ui/src/features/sessions/SessionsPage';
import { useTurnCollection } from '../../packages/myco-server/ui/src/hooks/use-turn-collection';
import { holdPendingLink } from '../../packages/myco-server/ui/src/lib/pending-link';
import { dashboardMe } from '../helpers/dashboard-permissions';
import { sessionEvidence } from '@myco-server-worker/read/session-evidence.js';

const originalFetch = globalThis.fetch;
const clients: QueryClient[] = [];
afterEach(() => { cleanup(); clients.splice(0).forEach(c => c.clear()); globalThis.fetch = originalFetch; window.sessionStorage.clear(); });
function setup(answer: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(answer(new URL(String(input), 'https://local'), init))) as typeof fetch;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  clients.push(client);
  client.setQueryData(['me'], dashboardMe({ member: { id: 'm', label: 'Member', role: 'member' } }));
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}><MemoryRouter>{children}</MemoryRouter></QueryClientProvider>;
  return { client, wrapper };
}
const empty = () => Response.json({ rows: [], cursor: null, members: [], projects: [], items: [] });
const session = { sessionId: 's', projectId: 'p', startedBy: null, continues: null, title: 'Retained session', summary: 'Saved summary', firstReceivedAt: 1, lastReceivedAt: 2, startedAt: 1, endedAt: 2, agent: null, branch: null };
const detail = () => ({ ...sessionEvidence(null, null), session: { ...session }, outcome: { runs: [], spores: { total: 0, items: [] } }, turnContexts: {} });

it('retains a newer folder edit while the submitted revision settles', async () => {
  let value: string[] = [];
  let finish!: () => void;
  const { wrapper } = setup((url, init) => {
    if (init?.method === 'PUT') return new Promise(resolve => { finish = () => { value = JSON.parse(String(init.body)).value; resolve(Response.json({ applied: true })); }; });
    if (url.pathname.endsWith('/settings')) return Response.json({ leaves: [{ leaf: 'capture.plan_dirs', configured: true, value, updatedAt: null, updatedBy: null }] });
    return empty();
  });
  render(<MachineSettingsDialog machine={{ id: 'mac', name: 'Local' }} onClose={() => {}} />, { wrapper });
  const add = async (folder: string) => { fireEvent.change(await screen.findByRole('textbox', { name: 'Plan folder to add' }), { target: { value: folder } }); fireEvent.click(screen.getByRole('button', { name: 'Add' })); };
  await add('plans/one');
  fireEvent.click(screen.getByRole('button', { name: 'Save folders' }));
  await waitFor(() => expect(finish).toBeDefined());
  await add('plans/two');
  await act(async () => finish());
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save folders' }).hasAttribute('disabled')).toBe(false));
  expect(screen.getByRole('button', { name: 'Remove plans/two' })).toBeTruthy();
});

it('restarts expired turn cursors after refreshing their parent', async () => {
  let parentReads = 0;
  const cursors: Array<string | null> = [];
  const initial = [{ id: 'old' }];
  const { client, wrapper } = setup(url => {
    if (!url.searchParams.has('collection')) { parentReads++; return Response.json({}); }
    cursors.push(url.searchParams.get('cursor'));
    return url.searchParams.has('cursor') ? Response.json({ error: 'stale_cursor' }, { status: 409 }) : Response.json({ rows: [{ id: 'current' }], cursor: null });
  });
  client.setQueryDefaults(['turn', 'p', 's', 'turn'], { queryFn: () => fetch('/parent').then(r => r.json()) });
  client.setQueryData(['turn', 'p', 's', 'turn'], {});
  const { result } = renderHook(() => useTurnCollection('p', 's', 'turn', 'responses', initial, 'expired', row => row.id), { wrapper });
  act(() => result.current.more());
  await waitFor(() => expect(result.current.error).toBeTruthy());
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.rows).toEqual([{ id: 'current' }]));
  expect(cursors).toEqual(['expired', null]);
  expect(parentReads).toBe(1);
});

it('keeps session data visible with the failed refresh and its retry', async () => {
  let failing = true;
  const { client, wrapper } = setup(url => url.pathname.endsWith('/sessions/s') ? failing ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json(detail()) : empty());
  client.setQueryData(['session', 'p', 's'], detail());
  render(<SessionPage projectId="p" sessionId="s" projectName="Local" />, { wrapper });
  await act(async () => { await client.refetchQueries({ queryKey: ['session', 'p', 's'] }); });
  expect(screen.getByRole('heading', { name: 'Retained session' })).toBeTruthy();
  expect((await screen.findByRole('alert')).textContent).toContain('Couldn’t refresh');
  failing = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('shows live-source failure and retries that source beside the session list', async () => {
  let failing = true;
  const { wrapper } = setup(url => url.searchParams.get('state') === 'open' && failing ? Response.json({ error: 'unavailable' }, { status: 503 }) : empty());
  render(<SessionsPage projectId="p" projectName={() => 'Local'} />, { wrapper });
  expect((await screen.findByRole('alert')).textContent).toContain('live sessions');
  failing = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('retains committed account linking while sign-in refresh fails and retries only the read', async () => {
  holdPendingLink(MYCO_TOKENS.link.format('x'.repeat(43)));
  let posts = 0;
  let failed = true;
  const { client, wrapper } = setup((url, init) => {
    if (url.pathname === '/auth/me') return failed ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json(dashboardMe({ member: { id: 'm', label: 'Member', role: 'member' } }));
    if (JSON.parse(String(init?.body)).confirm) { posts++; return Response.json({ linked: true, member: { id: 'm', label: 'Member' } }); }
    return Response.json({ preview: { member: { id: 'm', label: 'Member' } } });
  });
  client.setQueryData(['me'], dashboardMe({ member: null }));
  render(<LinkPage />, { wrapper });
  fireEvent.click(await screen.findByRole('button', { name: 'Connect this account' }));
  await waitFor(() => expect(screen.getByText(/Connected to/)).toBeTruthy());
  expect(screen.queryByRole('link', { name: 'Open Projects' })).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain('sign-in');
  failed = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByRole('link', { name: 'Open Projects' });
  expect(posts).toBe(1);
});
