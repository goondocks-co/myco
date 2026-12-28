/**
 * The dashboard as a member who is not an admin sees it (#1491): no page asks a route the route table declares
 * `admin`, and the controls that reach one are not offered, while the read views and their own runtimes stay.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { matchRoute } from '@myco-server-worker/routes.js';
import { INVITE_CONTROLS } from '@goondocks/myco-shared/member-protocol';

const MEMBER = { sub: '770001', login: 'teammate', member: { id: 'mem_2', label: 'teammate', role: 'member' as const } };
const NOW = Date.now();
const PROJECT = { projectId: 'live', name: 'Live', createdAt: 0, sessionCount: 1, lastActivityAt: NOW, archivedAt: null, archivedBy: null };
const EMPTY_ACTIVITY = { items: [], stats: { sessions: 0, openSessions: 0, sessionsLast7d: 0, prompts: 0, toolCalls: 0, plans: 0, attachments: 0, lastActivityAt: null } };
const CREDENTIAL = { id: 'mt_own', memberId: 'mem_2', machineId: 'laptop', runtimeLabel: null, lineageRoot: 'mt_own', expiresAt: NOW + 3_600_000, revokedAt: null, revokedBy: null, bytesWritten: 0, lineageStartedAt: 0, firstUsedAt: null, live: true, purpose: 'person' };

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

/** Every request the dashboard makes, as `METHOD path`; answered from `routes`, else 404. */
function server(routes: Record<string, () => Response>): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const pathname = new URL(href, 'https://s').pathname;
    asked.push(`${init?.method ?? 'GET'} ${pathname}`);
    return routes[pathname]?.() ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return asked;
}

const ROUTES_ANSWERED: Record<string, () => Response> = {
  '/auth/me': () => Response.json(dashboardMe(MEMBER)),
  '/api/projects': () => Response.json({ projects: [PROJECT] }),
  '/api/projects/live/activity': () => Response.json(EMPTY_ACTIVITY),
  '/api/members': () => Response.json({ members: [{ id: 'mem_2', label: 'teammate' }], cursor: null }),
  '/api/credentials': () => Response.json({ rows: [CREDENTIAL], cursor: null }),
  '/api/machines': () => Response.json({ machines: [{ machineId: 'laptop', name: null, live: true, canStop: true, stopReason: null, member: { id: 'mem_2', label: 'teammate', revoked: false }, claimedAt: 0, credentialCount: 1, liveCredentialCount: 1, bytesWritten: 0, firstSeenAt: 0, standing: 'allowed', stoppedBy: null, capture: [], lastCaptureAt: null }], cursor: null }),
  '/api/settings': () => Response.json({ leaves: [] }),
  '/api/tasks': () => Response.json({ tasks: [] }),
};

function mount(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
}

/** The requests among `asked` that reach a route only an admin is admitted to. */
const adminRequests = (asked: readonly string[]): string[] => asked.filter((line) => {
  const [method, pathname] = line.split(' ') as [string, string];
  const matched = matchRoute(method, pathname);
  return matched !== null && matched.route.auth === 'session' && matched.route.authority === 'admin';
});

describe('the dashboard for a member who is not an admin', () => {
  it('opens no admin page and asks no admin route, on the pages only an admin uses and on those everyone does', async () => {
    // The check itself: an admin route is told from a read view by the route table.
    expect(adminRequests(['GET /api/secrets', 'GET /api/projects'])).toEqual(['GET /api/secrets']);
    for (const [path, adminOnly] of [
      ['/settings', true], ['/settings/connections', true], ['/settings/advanced', true], ['/status/health', true], ['/p/live/settings', true],
      ['/p/live', false], ['/p/live/sessions/s1', false], ['/p/live/work', false], ['/projects', false], ['/people', false],
    ] as const) {
      const asked = server(ROUTES_ANSWERED);
      mount(path);
      await screen.findByRole('navigation', { name: 'Pages' });
      if (adminOnly) expect(await screen.findByTestId('admin-only')).toBeTruthy();
      // Let every query the page mounts go out before reading what it asked.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect({ path, adminOnly: screen.queryByTestId('admin-only') !== null, switches: screen.queryAllByRole('switch').length }).toEqual({ path, adminOnly, switches: 0 });
      expect({ path, asked: adminRequests(asked) }).toEqual({ path, asked: [] });
      expect(screen.queryByRole('button', { name: INVITE_CONTROLS.invite })).toBeNull();
      cleanup();
    }
  });
});
