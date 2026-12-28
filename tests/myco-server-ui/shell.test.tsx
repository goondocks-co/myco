import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { rememberNavCollapsed } from '../../packages/myco-server/ui/src/lib/nav-collapse';

const ME = { sub: '583231', login: 'octocat', member: { id: 'mem_1', label: 'machine_1', role: 'admin' as const } };
const me = (body: unknown = ME, status = 200) => () => Response.json(dashboardMe(body), { status });
const NOW = Date.now();
const project = (projectId: string, name: string, sessionCount: number, lastActivityAt: number | null) =>
  ({ projectId, name, createdAt: 0, sessionCount, lastActivityAt, archivedAt: null, archivedBy: null });
const PROJECTS = [project('alpha', 'Alpha', 681, NOW - 60_000), project('beta', 'Beta', 194, NOW - 2 * 86_400_000)];
const EMPTY_ACTIVITY = { items: [], stats: { sessions: 0, openSessions: 0, sessionsLast7d: 0, prompts: 0, toolCalls: 0, plans: 0, attachments: 0, lastActivityAt: null } };

const originalFetch = globalThis.fetch;
const originalMatchMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  window.matchMedia = originalMatchMedia;
  window.location.hash = '';
  window.localStorage.clear();
  window.sessionStorage.clear();
  rememberNavCollapsed(false);
});

/** Answers each path from the table; anything else is 404. Restored after every test so no sibling sees it. */
function server(routes: Record<string, () => Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const pathname = new URL(href, 'https://s').pathname;
    return routes[pathname]?.() ?? new Response(null, { status: 404 });
  }) as typeof fetch;
}

const signedIn = (who: unknown = ME): Record<string, () => Response> => ({
  '/auth/me': me(who),
  '/api/projects': () => Response.json({ projects: PROJECTS }),
  '/api/projects/alpha/activity': () => Response.json(EMPTY_ACTIVITY),
  '/api/projects/beta/activity': () => Response.json(EMPTY_ACTIVITY),
  '/api/sessions': () => Response.json({ rows: [], cursor: null }),
  '/api/members': () => Response.json({ members: [] }),
});

function Location() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function mount(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

const location = () => screen.getByTestId('location').textContent;

describe('the dashboard shell', () => {
  it('tells a signed-in account that no member is linked to it, and never shows it the dashboard', async () => {
    server({ ...signedIn({ ...ME, member: null }) });
    mount('/projects');
    expect(await screen.findByText(/isn.t connected to a member yet/)).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(document.body.textContent).not.toContain('Alpha');
  });

  it('serves the link page to a signed-in non-member: the confirm names the member the key was minted for, and the key is never sent until confirmed', async () => {
    const posts: unknown[] = [];
    let label = 'laptop';
    server({
      '/auth/me': me({ ...ME, member: null }),
      '/auth/link': () => Response.json({ preview: { member: { id: 'mem_2', label } } }),
    });
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push(JSON.parse(String(init.body)));
      return inner(input, init);
    }) as typeof fetch;
    window.location.hash = '#' + MYCO_TOKENS.link.format('k'.repeat(43));
    mount('/link');
    expect(await screen.findByText(/Connect this account/)).toBeTruthy();
    expect(screen.getByText('laptop')).toBeTruthy();
    expect(posts).toEqual([{ key: MYCO_TOKENS.link.format('k'.repeat(43)) }]);
    cleanup();
    label = 'mem_2';
    mount('/link');
    expect((await screen.findByText(/to the member this link names\?$/)).textContent).toMatch(/^Connect @\S+ to the member this link names\?$/);
    window.sessionStorage.clear();
  });
});

it('refuses a malformed invitation before offering a command to run', async () => {
  window.location.hash = '#$(touch%20fixture)';
  mount('/join');
  expect(await screen.findByRole('heading', { name: 'This link carries no valid invitation' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
});

describe('signing out', () => {
  for (const [answer, status] of [['that worked', 204], ['answered that the session is over', 401]] as const) {
    it(`says a sign-out that failed left the person signed in, and opens the signed-out page once a try ${answer}`, async () => {
      let logout = 503;
      server({ ...signedIn(), '/auth/logout': () => new Response(null, { status: logout }) });
      const left = spyOn(window.location, 'assign').mockImplementation(() => undefined);
      try {
        mount('/sessions');
        fireEvent.keyDown(await screen.findByRole('button', { name: /^Account and appearance/ }), { key: 'Enter' });
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
        expect((await screen.findByRole('alert')).textContent).toContain('you’re still signed in');
        expect(left).not.toHaveBeenCalled();
        logout = status;
        fireEvent.click(screen.getByRole('button', { name: 'Try signing out again' }));
        await waitFor(() => expect(left).toHaveBeenCalledWith('/'));
      } finally { left.mockRestore(); }
    });
  }
});
