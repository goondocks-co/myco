import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';

const ME = { sub: '583231', login: 'octocat', member: { id: 'mem_1', label: 'chris', role: 'admin' as const } };
const NOW = Date.now();
const LIVE = { projectId: 'live', name: 'Live', createdAt: 0, sessionCount: 3, lastActivityAt: NOW, archivedAt: null, archivedBy: null };
const ARCH = { projectId: 'arch', name: 'Arch', createdAt: 0, sessionCount: 1, lastActivityAt: NOW - 1000, archivedAt: NOW - 500, archivedBy: 'mem_1' };
const EMPTY_ACTIVITY = { items: [], stats: { sessions: 0, openSessions: 0, sessionsLast7d: 0, prompts: 0, toolCalls: 0, plans: 0, attachments: 0, lastActivityAt: null } };

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

function server(routes: Record<string, (init?: RequestInit) => Response>): { posts: string[]; patches: Array<{ path: string; body: unknown }> } {
  const posts: string[] = [];
  const patches: Array<{ path: string; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const pathname = new URL(href, 'https://s').pathname;
    if (init?.method === 'POST') posts.push(pathname);
    if (init?.method === 'PATCH') patches.push({ path: pathname, body: JSON.parse(String(init.body)) });
    return routes[pathname]?.(init) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return { posts, patches };
}

const base = (projects: unknown[], extra: Record<string, (init?: RequestInit) => Response> = {}) => ({
  '/auth/me': () => Response.json(dashboardMe(ME)),
  '/api/members': () => Response.json({ members: [{ id: 'mem_1', label: 'chris', role: 'admin', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 1 }] }),
  '/api/projects': () => Response.json({ projects }),
  '/api/projects/live/activity': () => Response.json(EMPTY_ACTIVITY),
  '/api/projects/arch/activity': () => Response.json(EMPTY_ACTIVITY),
  ...extra,
});

/** Opens a project's menu, the way a keyboard does. */
async function openMenu(name: string) {
  fireEvent.keyDown(await screen.findByRole('button', { name: `Actions for ${name}` }), { key: 'Enter' });
  return screen.findByRole('menu');
}

function mount(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
}

describe('Projects', () => {
  it('says it is loading while the list is unread, never that there are no projects', async () => {
    server(base([], { '/api/projects': () => new Promise<Response>(() => undefined) as unknown as Response }));
    mount('/projects');
    expect(await screen.findByRole('status', { name: 'Loading projects' })).toBeTruthy();
    expect(screen.queryByText('No projects yet.')).toBeNull();
  });

  it('asks before archiving, names the consequence, and posts the archive', async () => {
    const { posts } = server(base([LIVE], { '/api/projects/live/archive': () => Response.json({ archived: true, archivedBy: 'mem_1' }) }));
    mount('/projects');
    fireEvent.click(within(await openMenu('Live')).getByRole('menuitem', { name: 'Archive' }));
    expect(await screen.findByText('Archive Live?')).toBeTruthy();
    expect(screen.getByText(/nothing new is captured here and no new task starts here. A run already going isn’t stopped by archiving/)).toBeTruthy();
    expect(posts).toEqual([]);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive project' }));
    await screen.findByRole('list', { name: 'Projects' });
    expect(posts).toEqual(['/api/projects/live/archive']);
  });

  describe('removing an archived project', () => {
    const HELD = { sessions: 0, deletions: 0, spores: 0, runs: 0, retiredSpores: 0 };
    async function asked(holds: object) {
      const sent: string[] = [];
      server(base([LIVE, ARCH], {
        '/api/projects/arch/removal': () => Response.json({ ...HELD, ...holds }),
        '/api/projects/arch': (init) => { sent.push(String(init?.method)); return Response.json({ removed: true }); },
      }));
      mount('/projects');
      fireEvent.click(await screen.findByRole('button', { name: 'Archived (1)' }));
      fireEvent.click(within(await openMenu('Arch')).getByRole('menuitem', { name: 'Remove' }));
      return { sent, dialog: within(await screen.findByRole('dialog')) };
    }

    it('names what it still holds, each with where to see to it, and removes nothing', async () => {
      const { sent, dialog } = await asked({ sessions: 101, spores: 1 });
      const left = within(await dialog.findByRole('list')).getAllByRole('listitem');
      expect(left.map((line) => within(line).getByRole('link').getAttribute('href'))).toEqual(['/p/arch/sessions', '/p/arch/knowledge']);
      expect(left[0]!.textContent).toContain('more than 100 sessions');
      expect(dialog.getByRole('button', { name: 'Remove project' })).toHaveProperty('disabled', true);
      expect(sent).toEqual([]);
    });

    it('removes an empty one once confirmed, after saying what stays stored', async () => {
      const { sent, dialog } = await asked({ retiredSpores: 2 });
      expect(await dialog.findByText(/2 retired spores/)).toBeTruthy();
      expect(sent).toEqual([]);
      fireEvent.click(dialog.getByRole('button', { name: 'Remove project' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(sent).toEqual(['DELETE']);
    });
  });
});
