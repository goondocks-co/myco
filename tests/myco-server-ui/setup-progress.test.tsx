import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { Projects } from '../../packages/myco-server/ui/src/pages/Projects';
import { GetStarted } from '../../packages/myco-server/ui/src/features/today/GetStarted';
import type { SetupAnswer, SetupStepId } from '../../packages/myco-server/ui/src/features/today/wire';
import { dashboardMe } from '../helpers/dashboard-permissions';

const originalFetch = globalThis.fetch;
let client: QueryClient;
afterEach(() => { cleanup(); client?.clear(); localStorage.clear(); globalThis.fetch = originalFetch; });
const ADMIN_STEPS: SetupStepId[] = ['owner', 'sign-in', 'machine', 'project', 'repository-access', 'capture', 'runner', 'work'];
/** The server's answer while steps remain: `done` names the steps that hold. */
const steps = (done: SetupStepId[] = ['owner', 'sign-in'], over: Partial<Extract<SetupAnswer, { complete: false }>> = {}, ids = ADMIN_STEPS): SetupAnswer => ({
  scope: ids === ADMIN_STEPS ? 'deployment' : 'member', complete: false, steps: ids.map(id => ({ id, done: done.includes(id) })), viewerIsOwner: true, repositoriesConnected: 0, runnerInContact: false, queuedWithoutRunner: false, ...over });
const empty = steps();
function mount(role: 'admin' | 'member' = 'admin', answer: () => Response = () => Response.json(empty), projects = false) {
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'https://s'); asked.push(url.pathname);
    if (url.pathname === '/api/projects') return Response.json({ projects: [] });
    if (url.pathname === '/api/members') return Response.json({ members: [] });
    return url.pathname === '/auth/me' ? Response.json(dashboardMe({ owner: role === 'admin', member: { id: 'viewer', role } })) : answer();
  }) as typeof fetch;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[projects ? '/projects' : '/']}>{projects ? <Projects /> : <GetStarted />}</MemoryRouter></QueryClientProvider>);
  return { asked, view };
}
const item = (id: string) => document.querySelector(`[data-setup-item="${id}"]`)!;

describe('Get started checklist', () => {
  it('reads setup once and identifies done, next and later with existing commands', async () => {
    const { asked } = mount(); await waitFor(() => expect(item('machine').getAttribute('data-state')).toBe('next'));
    expect(item('owner').getAttribute('data-state')).toBe('done');
    expect(item('sign-in').getAttribute('data-state')).toBe('done');
    expect(item('project').getAttribute('data-state')).toBe('later');
    expect(item('runner').textContent).toContain(`myco setup --runner ${window.location.origin}`);
    expect(item('machine').textContent).toContain(`myco setup --join ${window.location.origin}`);
    expect(item('project').textContent).toContain('myco member join');
    expect(item('repository-access').getAttribute('data-state')).toBe('later');
    expect(within(item('repository-access') as HTMLElement).getByRole('link', { name: 'Repositories' }).getAttribute('href')).toBe('/settings/repositories#github-app');
    expect(item('work').textContent).toContain('last 31 days');
    expect(asked.filter(path => path === '/api/setup')).toHaveLength(1);
    expect(within(item('runner') as HTMLElement).getByRole('link').getAttribute('href')).toBe('/work/runners');
  });

  it('combines the member’s project and capture into one actionable item with no fleet details', async () => {
    mount('member', () => Response.json(steps([], { viewerIsOwner: false, repositoriesConnected: null, queuedWithoutRunner: true }, ['machine', 'project-capture'])));
    await waitFor(() => expect(item('machine').getAttribute('data-state')).toBe('next'));
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(item('project-capture').textContent).toContain('Start a session in your agent in that repository');
    expect(document.querySelector('[data-setup-item="runner"]')).toBeNull();
    expect(screen.getByText(/Myco’s work runs on machines an admin chooses/)).toBeTruthy();
    expect(screen.getByText(/Work is waiting for an admin/)).toBeTruthy();
  });

  it('uses owner-linked wording for an admin who is not the owner', async () => {
    mount('admin', () => Response.json(steps(undefined, { viewerIsOwner: false })));
    expect(await screen.findByText('Owner linked')).toBeTruthy();
    expect(screen.queryByText('You’re the owner')).toBeNull();
  });

  it('warns about queued work without marking it ready', async () => {
    mount('admin', () => Response.json(steps(undefined, { queuedWithoutRunner: true })));
    await waitFor(() => expect(item('runner').querySelector('[data-tone=warn]')).toBeTruthy());
    expect(item('runner').querySelector('[data-tone="warn"]')).toBeTruthy();
    expect(item('runner').getAttribute('data-state')).toBe('later');
  });

  it('asks for a runner’s set-up to be finished, not for another one, while one is connected', async () => {
    mount('admin', () => Response.json(steps(undefined, { runnerInContact: true })));
    await waitFor(() => expect(item('runner')).toBeTruthy());
    expect(item('runner').querySelector('code')).toBeNull();
    expect(within(item('runner') as HTMLElement).getByRole('link')).toBeTruthy();
    const unfinished = item('runner').textContent;
    cleanup();
    mount('admin', () => Response.json(steps(['runner'], { runnerInContact: true })));
    await waitFor(() => expect(item('runner').getAttribute('data-state')).toBe('done'));
    expect(unfinished).not.toContain(item('runner').querySelector('.font-medium')!.textContent!);
  });

  it('does not keep green ticks when a refresh fails or an observation changes', async () => {
    let answer = steps(ADMIN_STEPS.filter(id => id !== 'owner'), { repositoriesConnected: 1 });
    let failed = false;
    mount('admin', () => failed ? new Response(null, { status: 503 }) : Response.json(answer));
    await waitFor(() => expect(item('capture').getAttribute('data-state')).toBe('done'));
    // Done describes what is stored, never a live claim about what GitHub lets Myco read.
    expect(item('repository-access').getAttribute('data-state')).toBe('done');
    expect(item('repository-access').textContent).toContain('1 Project is connected to its repository');
    expect(item('repository-access').textContent).not.toContain('Let Myco read');
    failed = true;
    await client.invalidateQueries({ queryKey: ['setup-progress'] });
    await waitFor(() => expect(item('capture').getAttribute('data-state')).toBe('unchecked'));
    expect(item('runner').getAttribute('data-state')).toBe('unchecked');
    failed = false;
    answer = steps(['owner', 'sign-in', 'machine', 'project', 'repository-access'], { repositoriesConnected: 1 });
    await client.invalidateQueries({ queryKey: ['setup-progress'] });
    await waitFor(() => expect(item('capture').getAttribute('data-state')).toBe('next'));
    expect(item('runner').getAttribute('data-state')).toBe('later');
  });

  it('hides for a week in this browser, without persisting progress, then shows again', async () => {
    const { view } = mount(); await screen.findByText('You’re the owner');
    fireEvent.click(screen.getByRole('button', { name: 'Hide for a week' }));
    expect(screen.queryByText('Get started')).toBeNull();
    expect(localStorage.length).toBe(1);
    view.unmount(); const again = mount(); expect(screen.queryByText('Get started')).toBeNull();
    again.view.unmount();
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 7 * 24 * 60 * 60_000 + 1);
    try { mount(); expect(await screen.findByText('You’re the owner')).toBeTruthy(); } finally { clock.mockRestore(); }
  });
  for (const role of ['admin', 'member'] as const) it(`renders nothing for a ${role} whose completion is stored and never asks again`, async () => {
    const { asked, view } = mount(role, () => Response.json({ scope: role === 'admin' ? 'deployment' : 'member', complete: true, completedAt: 1 }));
    await waitFor(() => expect(asked.filter(path => path === '/api/setup')).toHaveLength(1));
    await client.invalidateQueries({ queryKey: ['setup-progress'] });
    view.unmount(); render(<QueryClientProvider client={client}><MemoryRouter><GetStarted /></MemoryRouter></QueryClientProvider>);
    await Bun.sleep(45);
    expect([asked.filter(path => path === '/api/setup').length, document.querySelector('[data-get-started]')]).toEqual([1, null]);
    // Kept for the life of the open dashboard, not only the five minutes an unwatched answer usually lasts.
    expect(client.getQueryCache().findAll({ queryKey: ['setup-progress'] }).filter(query => query.state.data).map(query => query.options.gcTime)).toEqual([Infinity]);
  });

  it('retires Get started only for the scope the answer speaks for, and asks who the viewer is again', async () => {
    const { asked, view } = mount('admin', () => Response.json({ scope: 'member', complete: true, completedAt: 1 }));
    await waitFor(() => expect(asked.filter(path => path === '/auth/me').length).toBeGreaterThan(1));
    view.unmount(); render(<QueryClientProvider client={client}><MemoryRouter><GetStarted /></MemoryRouter></QueryClientProvider>);
    await waitFor(() => expect(asked.filter(path => path === '/api/setup').length).toBeGreaterThan(1));
  });

  it('asks once while hidden and restores an unfinished Get started from the Projects empty state', async () => {
    localStorage.setItem('myco:get-started:hidden', String(Date.now() + 60_000));
    const { asked } = mount('admin', () => Response.json(empty), true);
    const show = await screen.findByRole('button', { name: 'Show Get started' });
    expect(asked.filter(path => path === '/api/setup')).toHaveLength(1);
    fireEvent.click(show);
    await waitFor(() => expect(item('machine').getAttribute('data-state')).toBe('next'));
    expect(localStorage.getItem('myco:get-started:hidden')).toBeNull();
    expect(within(item('project') as HTMLElement).queryByRole('link', { name: 'Projects' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Hide for a week' }));
    expect(screen.getByText('No projects yet.')).toBeTruthy();
  });

  it('offers nothing to a browser that hid Get started once setup is complete', async () => {
    localStorage.setItem('myco:get-started:hidden', String(Date.now() + 60_000));
    const { asked } = mount('admin', () => Response.json({ scope: 'deployment', complete: true, completedAt: 1 }), true);
    await waitFor(() => expect(asked).toContain('/api/setup'));
    expect(await screen.findByText('No projects yet.')).toBeTruthy();
    await Bun.sleep(45);
    expect([screen.queryByRole('button', { name: 'Show Get started' }), asked.filter(path => path === '/api/setup').length]).toEqual([null, 1]);
    cleanup();
    mount('member', () => Response.json({ scope: 'member', complete: true, completedAt: 1 }), true);
    expect(await screen.findByText('You are not in a project yet. An admin adds you to one.')).toBeTruthy();
  });

  it('keeps the checklist usable when the storage getter throws', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new DOMException('blocked', 'SecurityError'); } });
    try {
      mount(); await waitFor(() => expect(item('machine').getAttribute('data-state')).toBe('next'));
      fireEvent.click(screen.getByRole('button', { name: 'Hide for a week' }));
      expect(screen.queryByRole('heading', { name: 'Get started' })).toBeNull();
    } finally { Object.defineProperty(globalThis, 'localStorage', descriptor); }
  });

  it('keeps dismissal working when storage writes are refused', async () => {
    const write = spyOn(window.Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError'); });
    try {
      mount(); await screen.findByText('You’re the owner');
      fireEvent.click(screen.getByRole('button', { name: 'Hide for a week' }));
      expect(screen.queryByRole('heading', { name: 'Get started' })).toBeNull();
    } finally { write.mockRestore(); }
  });

});

it('says setup progress couldn’t be read when the first read fails, and reads it again on Retry', async () => {
  let failing = true;
  mount('admin', () => failing ? new Response('', { status: 503 }) : Response.json(empty));
  expect((await screen.findByText(/Couldn’t read how far setup has got/)).closest('[data-get-started]')).toBeTruthy();
  failing = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(item('machine').getAttribute('data-state')).toBe('next'));
});

it('renders nothing of Get started while its first read is pending', async () => {
  let answer: (response: Response) => void = () => undefined;
  const { asked } = mount('admin', () => new Promise<Response>((resolve) => { answer = resolve; }) as unknown as Response);
  await waitFor(() => expect(asked).toContain('/api/setup'));
  expect(document.querySelector('[data-get-started]')).toBeNull();
  answer(Response.json(empty));
  await waitFor(() => expect(item('machine').getAttribute('data-state')).toBe('next'));
});

it('asks an admin for repository access next once a project exists and no project reads its repository', async () => {
  mount('admin', () => Response.json(steps(['owner', 'sign-in', 'machine', 'project'])));
  await waitFor(() => expect(item('repository-access').getAttribute('data-state')).toBe('next'));
  expect(item('repository-access').textContent).toContain('Install this server’s GitHub App on the account that owns your repositories');
});
