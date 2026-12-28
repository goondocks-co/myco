/**
 * Who does Myco's work, as an administrator changes it: a backup added, a login replaced, a test that fails or never
 * starts, a change by someone else, a list for one runner, and what a reader who is no administrator is shown.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import type { RunnerOnList, SaveAgents, StartTest } from '../../packages/myco-shared/src/agents-list';
import { agentsServer, CURRENT_CAPABILITIES, type AgentsServer } from '../helpers/agents-list';
import { dashboardMe } from '../helpers/dashboard-permissions';

const NOW = Date.now();
const PASTED = 'sk-ant-oat01-sample-not-a-login';
const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

const record = ({ id, name, connected }: RunnerOnList, over: Record<string, unknown> = {}) => ({ id, name, machineId: null, state: 'enabled', display: connected ? 'Online' : 'Offline', connected, busy: null, lastSeenAt: NOW, createdAt: NOW, createdBy: null,
  removedAt: null, lastCompleted: null, lastFailed: null, lastAttempted: null, lastResult: null, lastCheckAt: NOW, lastReason: null, readiness: { state: 'ready', reason: '', observedAt: NOW }, offers: [{ id: 'claude-code', authenticated: true }],
  capabilities: CURRENT_CAPABILITIES, labels: [], preference: null, models: [], channel: 'alpha', version: '2.0.0', latestVersion: null, updateState: null, updateRequest: null, blockedVersion: null, ...over });

function open(server: AgentsServer, path = '/settings', { role = 'admin', records = {} }: { role?: 'admin' | 'member'; records?: Record<string, Record<string, unknown>> } = {}) {
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input), 'https://s');
    asked.push(pathname);
    if (pathname.startsWith('/api/agents')) {
      const { status, json } = server.answer(init?.method ?? 'GET', pathname, init?.body == null ? undefined : JSON.parse(String(init.body)));
      return Response.json(json, { status });
    }
    if (pathname === '/auth/me') return Response.json(dashboardMe({ sub: '1', login: 'ada', member: { id: 'mem_1', label: 'Ada', role } }));
    if (pathname === '/api/runners') return Response.json({ observedAt: NOW, runners: server.list().runners.map((runner) => record(runner, records[runner.id])), cursor: null, totals: { active: 1 } });
    if (pathname === '/api/runners/removed') return Response.json({ runners: [], cursor: null });
    if (pathname === '/api/settings') return Response.json({ leaves: [{ leaf: 'agent.scheduled_tasks_enabled', configured: true, value: true, stored: true, effective: true, effectiveValue: true, source: 'configured', state: 'active', reason: null, updatedAt: null, updatedBy: null, retired: false, appliesTo: ['cloudflare', 'bun'], revision: '1' }], taskTiers: [] });
    if (pathname === '/api/projects') return Response.json({ projects: [] });
    if (pathname === '/api/members') return Response.json({ members: [] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  return { client, asked };
}

const saves = (server: AgentsServer) => server.sent.filter(({ method }) => method === 'PUT').map(({ body }) => body as SaveAgents);
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const choose = async (name: RegExp) => fireEvent.click(await screen.findByRole('radio', { name }));
const row = (agent: string) => waitFor(() => { const found = document.querySelector<HTMLElement>(`[data-agent-entry="${agent}"]`); if (found === null) throw new Error(`${agent} is not on the list`); return found; });
const note = async (words: string) => waitFor(() => expect(document.querySelector('[data-list-note]')?.textContent).toContain(words));

/** Gives Claude Code a pasted token and waits for the test's answer. */
async function giveNewLogin() {
  await press('New login for Claude Code');
  await choose(/A Claude subscription/);
  fireEvent.change(screen.getByLabelText('Token'), { target: { value: PASTED } });
  await press('Test it');
}

describe('the list of who does Myco’s work', () => {
  it('adds a tested backup, says yes to a login billed for use as it is saved, and takes it off again on Undo', async () => {
    const server = agentsServer('working', { now: NOW });
    open(server);
    await press('Add a backup');
    expect((await screen.findByRole('radio', { name: /OpenCode/ }) as HTMLInputElement).disabled).toBe(true);
    await choose(/Codex/);
    await press('Next');
    await choose(/An OpenAI API key/);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sample-key' } });
    await press('Test it');
    await press('Add as a backup');
    await note('Codex is ready to take over');
    expect(saves(server)[0]).toMatchObject({ revision: 1, entries: [{ id: 'entry_1' }, { testId: 'test_1', agent: 'codex' }], acceptBilled: ['login_3'] });
    expect((await row('codex')).textContent).toContain('Ready to take over');
    await press('Undo');
    await waitFor(() => expect(server.list().entries.map(({ agent }) => agent)).toEqual(['claude-code']));
  });

  it('gives an agent whose login ended another in its place with its models kept, and holds the pasted value nowhere once sent', async () => {
    const server = agentsServer('ended', { now: NOW, logins: [{ name: 'Ada plan' }] });
    server.elsewhere((list) => { list.entries[0]!.models.high = 'opus-next'; });
    const { client } = open(server);
    await screen.findByText(/Codex took over from Claude Code/);
    await giveNewLogin();
    expect((server.sent[0]!.body as StartTest).login).toEqual({ kind: 'token', name: 'Ada plan', value: PASTED });
    await press('Use this login');
    await note('Claude Code uses Ada plan now');
    expect(saves(server)[0]!.entries![0]).toEqual({ testId: 'test_1', agent: 'claude-code', models: { low: null, default: null, high: 'opus-next' }, efforts: { low: null, default: null, high: null } });
    await waitFor(() => expect(document.querySelector('[data-agent-notice]')).toBeNull());
    expect((await row('claude-code')).textContent).toContain('Doing the work');
    const kept = JSON.stringify([client.getQueryCache().getAll().map(({ queryKey, state }) => [queryKey, state.data]), client.getMutationCache().getAll().map(({ state }) => state), { ...window.localStorage }, { ...window.sessionStorage }]);
    expect(`${kept}${document.body.innerHTML}${[...document.querySelectorAll('input')].map(({ value }) => value).join()}`).not.toContain(PASTED);
  });

  it('cancels a test that began just as the person left', async () => {
    const server = agentsServer('ended', { now: NOW });
    server.next = 'not-taken';
    open(server);
    const answers = globalThis.fetch;
    let begin = () => {};
    const held = new Promise<void>((resolve) => { begin = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => { if (init?.method === 'POST') await held; return answers(input, init); }) as typeof fetch;
    await giveNewLogin();
    await press('Cancel');
    begin();
    await waitFor(() => expect(server.sent.map(({ method }) => method)).toEqual(['POST', 'DELETE']));
  });

  it('keeps what was typed when someone else changed the list first, says so, and saves it on top of theirs', async () => {
    const server = agentsServer('ended', { now: NOW });
    open(server);
    await giveNewLogin();
    await screen.findByRole('dialog', { name: 'Claude Code works' });
    server.elsewhere((list) => { list.entries.reverse(); });
    await press('Use this login');
    const dialog = screen.getByRole('dialog');
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Someone else changed the list while you were here, so nothing was saved.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use this login' }));
    await note('Claude Code uses Team subscription now');
    expect(server.list().entries.map(({ agent }) => agent)).toEqual(['codex', 'claude-code']);
  });

  it('gives one runner a list of its own from its page, which offers no login, and changes that list on Agents', async () => {
    const server = agentsServer('ended', { now: NOW, runners: [{ id: 'rn_mini', name: 'mini' }, { id: 'rn_mac', name: 'mac' }] });
    open(server, '/settings/people/runners/rn_mini');
    const standings = await screen.findByRole('list', { name: 'Who does Myco’s work on mini' });
    expect(within(standings).getAllByRole('listitem').map((each) => each.textContent)).toEqual([
      expect.stringMatching(/^1\. Claude CodeCan’t runTeam subscription · uses a Claude accountClaude Code’s login has ended\./), expect.stringContaining('2. CodexDoing the workChatGPT plan'),
    ]);
    await press('Give mini its own list');
    expect(await screen.findByText('It has a list of its own')).toBeTruthy();
    for (const name of [/New login/, /Add a backup/, /^Change /]) expect(screen.queryByRole('button', { name })).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'Change it in Settings › Agents' }));
    const own = within(await screen.findByRole('region', { name: 'Who does Myco’s work on mini' }));
    fireEvent.click(own.getByRole('button', { name: 'Move Codex up' }));
    await waitFor(() => expect(server.list().ownLists.rn_mini!.map(({ agent }) => agent)).toEqual(['codex', 'claude-code']));
    expect(server.list().entries.map(({ agent }) => agent)).toEqual(['claude-code', 'codex']);
    fireEvent.click(own.getByRole('button', { name: 'Use the server’s list' }));
    await waitFor(() => expect(server.list().ownLists).toEqual({}));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Who does Myco’s work on mini' })).toBeNull());
  });

  it('never undoes over a change someone else made after the save', async () => {
    const server = agentsServer('ended', { now: NOW });
    const { client } = open(server);
    await press('Move Codex up');
    await screen.findByRole('button', { name: 'Undo' });
    server.elsewhere((list) => { list.entries.pop(); });
    // The page has read their change by the time Undo is pressed.
    await act(() => client.refetchQueries({ queryKey: ['agents-list'] }));
    await press('Undo');
    expect((await screen.findByRole('alert')).textContent).toContain('Someone else changed the list after you');
    expect(server.list().entries.map(({ agent }) => agent)).toEqual(['codex']);
  });

  it('shows a member neither who pays nor how a login stands, and asks the server for neither', async () => {
    const server = agentsServer('ended', { now: NOW });
    const records = { rn_homelab: { display: 'Not ready', readiness: { state: 'unknown', code: 'not_signed_in', reason: 'Claude Code is signed out.', observedAt: NOW },
      offers: [{ id: 'claude-code', authenticated: false, signInFailure: { name: 'Claude Code', source: 'own', hint: 'Run claude there.' } }] } };
    const { asked } = open(server, '/settings/people/runners/rn_homelab', { role: 'member', records });
    expect(await screen.findByText(/Not ready; an administrator can see why/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/signed (in|out)|could not sign in|subscription|covered by|billed/i);
    expect(asked.filter((path) => path.startsWith('/api/agents'))).toEqual([]);
  });
});
