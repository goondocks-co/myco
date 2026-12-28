import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, waitFor } from '@testing-library/react';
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

});
