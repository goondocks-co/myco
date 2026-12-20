/**
 * The session gate shows visible progress before protected content mounts.
 *
 * The shell is a static bundle served ahead of the Worker, so the sign-in
 * redirect is the client's to make: until `GET /auth/me` answers, the document
 * shows sign-in progress and only the session request has left the browser; then exactly
 * one of the sign-in page, the not-a-member page, or the application.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { fetchJson } from '../../packages/myco-server/ui/src/lib/api';
import { createQueryClient } from '../../packages/myco-server/ui/src/lib/query-client';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';

const ME = { sub: '583231', login: 'octocat', member: { id: 'mem_1', label: 'machine_1', role: 'admin' as const } };
const never = () => new Promise<Response>(() => undefined);
const originalFetch = globalThis.fetch;
// Unmount after every test: a mounted client keeps its queries live, and a live query keeps the process up.
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

/** Answers each path from the table (a route may answer late or never); records every path asked. */
function server(routes: Record<string, () => Response | Promise<Response>>): { asked: string[] } {
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const pathname = new URL(href, 'https://s').pathname;
    asked.push(pathname);
    // A client asking the same path this often is looping; leave it waiting so the assertions can run and name it.
    if (asked.filter((p) => p === pathname).length > 25) return never();
    return routes[pathname]?.() ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return { asked };
}

function mount(path: string) {
  // The production client, with its retries run at once.
  const client = createQueryClient({ retryDelay: 0 });
  return render(
    <AppearanceProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <App />
        </MemoryRouter>
      </QueryClientProvider>
    </AppearanceProvider>,
  );
}

describe('the auth gate', () => {
  it('names the sign-in configuration command without mounting protected pages', async () => {
    const { asked } = server({ '/auth/me': () => Response.json({ error: 'sign_in_unconfigured' }, { status: 401 }) });
    mount('/projects');
    expect(await screen.findByRole('heading', { name: 'Set up GitHub sign-in' })).toBeTruthy();
    expect(screen.getByText(`GitHub sign-in is not set up for this Myco (${window.location.origin}). On the machine that created it, run myco setup to finish sign-in, then reload this page. Manual path: myco server github-app --target local --url ${window.location.origin} for self-hosting, or myco server github-app --target cloudflare --url ${window.location.origin} for Cloudflare.`)).toBeTruthy();
    expect(screen.queryByText('Sign in with GitHub')).toBeNull();
    expect(asked).toEqual(['/auth/me']);
  });

  it('names owner linking when the Deployment is unclaimed', async () => {
    server({ '/auth/me': () => Response.json({ sub: '9', login: 'octocat', member: null, membership: { state: 'unclaimed', reason: null } }) });
    mount('/projects');
    expect(await screen.findByRole('heading', { name: 'Finish linking the owner' })).toBeTruthy();
    expect(screen.getByText(/myco setup/)).toBeTruthy();
  });

  for (const path of ['/', '/projects', '/p/proj_1/sessions']) {
    it(`shows sign-in progress on ${path} while the session is unknown, and asks for nothing but /auth/me`, async () => {
      const { asked } = server({ '/auth/me': never, '/api/projects': () => Response.json(dashboardMe({ projects: [] })) });
      mount(path);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(screen.getByLabelText('Loading')).toBeTruthy();
      expect(screen.queryByRole('navigation')).toBeNull();
      expect(screen.getByText('Checking your sign-in…')).toBeTruthy();
      expect(screen.queryByRole('main')).toBeNull();
      expect(screen.queryByRole('heading')).toBeNull();
      expect(screen.queryByText('Sign in with GitHub')).toBeNull();
      expect([...new Set(asked)]).toEqual(['/auth/me']);
    });
  }

  it('signed out, shows the sign-in page and nothing else, and asks /auth/me exactly once', async () => {
    const { asked } = server({ '/auth/me': () => new Response(null, { status: 401 }), '/api/projects': () => Response.json(dashboardMe({ projects: [] })) });
    mount('/projects');
    const link = await screen.findByText('Sign in with GitHub');
    expect(link.getAttribute('href')).toBe('/auth/login?next=%2Fprojects');
    expect(screen.queryByRole('navigation')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(asked).toEqual(['/auth/me']);
  });

  it('shows a restarting message on the first failed session read and recovers without a reload', async () => {
    let reachable = false;
    server({ '/auth/me': () => reachable ? Response.json(dashboardMe(ME)) : new Response(null, { status: 503 }), '/api/projects': () => Response.json({ projects: [] }) });
    mount('/projects');
    expect(await screen.findByText('Myco is restarting or unreachable')).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    reachable = true;
    expect(await screen.findByRole('heading', { name: 'Projects', level: 1 }, { timeout: 4_000 })).toBeTruthy();
  });

  it('a session that ends while the dashboard is open hands the view back to the gate, asking /auth/me once more and no more', async () => {
    let signedIn = true;
    const { asked } = server({
      '/auth/me': () => (signedIn ? Response.json(dashboardMe(ME)) : new Response(null, { status: 401 })),
      '/api/projects': () => { signedIn = false; return new Response(null, { status: 401 }); },
    });
    mount('/projects');
    expect(await screen.findByText('Sign in with GitHub')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(asked.filter((p) => p === '/auth/me')).toEqual(['/auth/me', '/auth/me']);
  });

  it.each(['read', 'change'])('drops what an administrator was shown once a refused %s shows the viewer is one no longer', async (kind) => {
    let role: 'admin' | 'member' = 'admin';
    const client = createQueryClient({ retryDelay: 0 });
    server({ '/auth/me': () => Response.json(dashboardMe({ ...ME, member: { ...ME.member, role } })), '/api/projects': () => Response.json({ projects: [] }),
      '/api/admin-read': () => role === 'admin' ? Response.json({ secret: 'kept' }) : Response.json({ error: 'not_admin' }, { status: 403 }) });
    render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={['/projects']}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
    const before = await screen.findByRole('heading', { name: 'Projects', level: 1 });
    const read = (key: string) => client.fetchQuery({ queryKey: [key], staleTime: 0, queryFn: () => fetchJson('/api/admin-read') });
    await read('shown');
    expect(client.getQueryData(['shown'])).toEqual({ secret: 'kept' });
    role = 'member';
    const change = () => client.getMutationCache().build(client, { mutationFn: () => fetchJson('/api/admin-read') }).execute(undefined);
    await act(async () => { await (kind === 'read' ? read('refused') : change()).catch(() => undefined); });
    await waitFor(() => expect(client.getQueryData(['shown'])).toBeUndefined());
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Projects', level: 1 }) === before).toBe(false));
    client.clear();
  });

  it('drops a cached Project and a cached search once a heartbeat was read with other Projects, asking /auth/me once', async () => {
    let viewerScope = 'two Projects';
    const client = createQueryClient({ retryDelay: 0 });
    const { asked } = server({ '/auth/me': () => Response.json(dashboardMe({ ...ME, viewerScope })), '/api/projects': () => Response.json({ projects: [] }),
      '/api/work/now': () => Response.json({ viewerScope, running: [], waiting: [], needsYou: [], unavailable: [], marks: {} }) });
    render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={['/projects']}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
    await screen.findByRole('heading', { name: 'Projects', level: 1 });
    const kept = [['project', 'left'], ['search', 'a word']];
    const beat = () => act(async () => { await client.fetchQuery({ queryKey: ['work-now', 'all'], staleTime: 0, queryFn: () => fetchJson('/api/work/now') }); });
    for (const key of kept) client.setQueryData(key, { name: 'Left' });
    await beat();
    expect(kept.map(key => client.getQueryData(key))).toEqual([{ name: 'Left' }, { name: 'Left' }]);
    viewerScope = 'one Project';
    await beat();
    await waitFor(() => expect(kept.map(key => client.getQueryData(key))).toEqual([undefined, undefined]));
    await beat();
    expect(asked.filter(path => path === '/auth/me')).toHaveLength(2);
    client.clear();
  });

  it('leaves the page of a Project the viewer was just taken out of, asking /auth/me once', async () => {
    let inside = true;
    const refused = () => Response.json({ error: 'not_found' }, { status: 404 });
    const client = createQueryClient({ retryDelay: 0 }), project = { projectId: 'proj_left', name: 'Left', createdAt: 0, sessionCount: 1, lastActivityAt: 1, archivedAt: null, archivedBy: null };
    const { asked } = server({ '/auth/me': () => Response.json(dashboardMe({ ...ME, member: { ...ME.member, role: 'member' }, viewerScope: inside ? 'in it' : 'in none' })),
      '/api/projects': () => Response.json({ projects: inside ? [project] : [] }),
      '/api/work/now': () => inside ? Response.json({ viewerScope: 'in it', running: [], waiting: [], needsYou: [], unavailable: [], marks: {} }) : refused() });
    render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={['/p/proj_left/plans']}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
    await waitFor(() => expect(client.getQueryState(['work-now', 'proj_left'])?.status).toBe('success'));
    client.setQueryData(['plans', 'proj_left'], { secret: 'kept' });
    const beat = () => act(async () => { await client.fetchQuery({ queryKey: ['work-now', 'proj_left'], staleTime: 0, queryFn: () => fetchJson('/api/work/now') }).catch(() => undefined); });
    inside = false;
    await beat();
    await waitFor(() => expect(client.getQueryData(['plans', 'proj_left'])).toBeUndefined());
    expect(await screen.findByText('There is nothing at this address.')).toBeTruthy();
    await beat();
    expect(asked.filter(path => path === '/auth/me')).toHaveLength(2);
    client.clear();
  });

  it('a member reaches the application', async () => {
    server({ '/auth/me': () => Response.json(dashboardMe(ME)), '/api/projects': () => Response.json({ projects: [] }), '/api/setup': () => Response.json({ scope: 'deployment', complete: false, steps: [{ id: 'machine', done: false }, { id: 'runner', done: false }], viewerIsOwner: true, repositoriesConnected: 0, queuedWithoutRunner: false }) });
    mount('/projects');
    expect(await within(await screen.findByRole('main')).findByText('Get started')).toBeTruthy();
  });

  it('a signed-in account that is not a member reaches the not-a-member page', async () => {
    server({ '/auth/me': () => Response.json(dashboardMe({ ...ME, member: null })) });
    mount('/projects');
    await waitFor(() => expect(screen.queryByLabelText('Loading')).toBeNull());
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.getByRole('heading', { name: /octocat/ })).toBeTruthy();
  });

  it('tells a linked account its membership is inactive without offering a new-member link path', async () => {
    server({ '/auth/me': () => Response.json(dashboardMe({ ...ME, member: null, membership: { state: 'inactive' as const, reason: 'Your membership in this Deployment is inactive. Ask an administrator to restore your access.' } })) });
    mount('/projects');
    expect(await screen.findByRole('heading', { name: 'Your membership is inactive' })).toBeTruthy();
    expect(screen.getByText('Your membership in this Deployment is inactive. Ask an administrator to restore your access.')).toBeTruthy();
    expect(screen.queryByText(/connect your GitHub account/i)).toBeNull();
  });

  it('/link renders signed out, so the identity-link key survives the sign-in ahead', async () => {
    server({ '/auth/me': () => new Response(null, { status: 401 }) });
    mount('/link');
    await waitFor(() => expect(screen.queryByLabelText('Loading')).toBeNull());
    expect(screen.queryByText('Sign in to Myco')).toBeNull();
  });

  it('an unclaimed link page with no key names the owner recovery without asking for an admin', async () => {
    server({ '/auth/me': () => Response.json(dashboardMe({ ...ME, member: null, membership: { state: 'unclaimed' as const, reason: null } })) });
    mount('/link');
    expect(await screen.findByText(/myco setup/)).toBeTruthy();
    expect(screen.queryByText(/Ask an admin of this server/)).toBeNull();
  });

  it('/join renders whatever the session and asks the server nothing, not even who is signed in', async () => {
    const { asked } = server({ '/auth/me': never });
    mount('/join');
    expect(await screen.findByRole('heading', { name: 'Connect a machine to Myco' })).toBeTruthy();
    expect(screen.queryByLabelText('Loading')).toBeNull();
    expect(screen.queryByText('Sign in with GitHub')).toBeNull();
    expect(screen.queryByRole('navigation')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(asked).toEqual([]);
  });
});

it('retains the signed-in page and its outcome when identity refresh fails', async () => {
  const client = createQueryClient({ retryDelay: 0 });
  client.setQueryData(['me'], dashboardMe(ME));
  server({ '/auth/me': () => Response.json({ error: 'unavailable' }, { status: 503 }), '/api/projects': () => Response.json({ projects: [] }) });
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={['/projects']}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  const heading = await screen.findByRole('heading', { name: 'Projects', level: 1 });
  await act(async () => { await client.refetchQueries({ queryKey: ['me'] }); });
  expect(await screen.findByText('Showing the last successful sign-in read. Couldn’t refresh it.')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Projects', level: 1 }) === heading).toBe(true);
  client.clear();
});
