/**
 * Who does Myco's work, as an administrator changes it: a backup added, a login replaced, a test that fails or never
 * starts, a change by someone else, a list for one runner, and what a reader who is no administrator is shown.
 */
import { afterEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { NoteBar } from '../../packages/myco-server/ui/src/design/patterns/NoteBar';
import { endWords, noticeWords, standingOf, testProblem } from '../../packages/myco-server/ui/src/features/admin/agents/words';
import type { RunnerOnList, SaveAgents, StartTest } from '../../packages/myco-shared/src/agents-list';
import { modelRefusal } from '../../packages/myco-shared/src/execution-profile';
import { passedAgent } from '../../packages/myco-shared/src/agent-work';
import { loginFailed, testFailed } from '../../packages/myco-shared/src/run-holds';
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

  it('saves nothing for a login that is refused, or is not the kind chosen, and says why', async () => {
    const server = agentsServer('ended', { now: NOW });
    server.next = 'refused';
    open(server);
    await press('New login for Claude Code');
    await choose(/An Anthropic API key/);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: PASTED } });
    await press('Test it');
    expect((await within(await screen.findByRole('dialog')).findByRole('alert')).textContent).toContain('That is a subscription token.');
    expect(server.sent).toEqual([]);
    await press('Cancel');
    await giveNewLogin();
    const dialog = await screen.findByRole('dialog', { name: 'That login didn’t work' });
    expect(dialog.textContent).toContain('The login was refused. Nothing was changed.');
    await press('Try another login');
    expect(saves(server)).toEqual([]);
    expect(server.sent.filter(({ method }) => method === 'DELETE')).toEqual([]);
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

  it('ends the wait for a test no runner takes with a plain reason', async () => {
    const server = agentsServer('ended', { now: NOW });
    server.next = 'not-taken';
    const { client } = open(server);
    await giveNewLogin();
    await screen.findByRole('dialog', { name: 'Testing Claude Code' });
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 4 * 60_000);
    try {
      await client.refetchQueries({ queryKey: ['agent-test'] });
      expect((await screen.findByRole('dialog', { name: 'The test didn’t start' })).textContent).toContain('homelab-mini didn’t take the test. It may be asleep, or busy with a long job.');
    } finally { clock.mockRestore(); }
    // Leaving it cancels it, so its runner never takes a test nobody waits for.
    await press('Cancel');
    await waitFor(() => expect(server.sent.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/agents/tests/test_1' }));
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

  it('says that a runner’s own list is empty, not that the runner isn’t ready', async () => {
    const server = agentsServer('working', { now: NOW, runners: [{ id: 'rn_mini', name: 'mini' }] });
    server.answer('PUT', '/api/agents', { revision: server.list().revision, runnerId: 'rn_mini', entries: [] });
    open(server, '/settings', { records: { rn_mini: { display: 'Not ready', readiness: { state: 'unknown', code: 'agent_unavailable', reason: 'No agent chosen can run here.', observedAt: NOW } } } });
    await waitFor(() => expect(document.querySelector('[data-runner-now]')?.textContent).toBe('No agent work here: its own list is empty.'));
  });

  it('keeps a refused model name in its field beside what the agent takes, and closes the field once one is saved', async () => {
    const server = agentsServer('working', { now: NOW });
    const answer = server.answer.bind(server);
    server.answer = (method, path, body) => {
      const refused = method === 'PUT' ? modelRefusal('claude-code', (body as SaveAgents).entries?.[0]?.models?.low) : null;
      return refused === null ? answer(method, path, body) : { status: 400, json: { applied: false, reason: 'malformed', detail: refused } };
    };
    open(server);
    await press('Change Claude Code');
    (window.HTMLElement.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
    fireEvent.click(await screen.findByLabelText(/^Small jobs/));
    fireEvent.click(await screen.findByRole('option', { name: 'Type a model name' }));
    const field = () => screen.queryByLabelText<HTMLInputElement>('Small jobs model name');
    fireEvent.change(field()!, { target: { value: 'audit-model' } });
    await press('Save');
    expect((await screen.findByRole('alert')).textContent).toBe('Claude Code doesn’t take that model name. Use haiku, sonnet, opus, fable, or a claude-* model ID. Nothing was changed.');
    expect(field()!.value).toBe('audit-model');
    fireEvent.change(field()!, { target: { value: 'sonnet' } });
    await press('Save');
    await waitFor(() => expect(field()).toBeNull());
    expect(server.list().entries[0]!.models.low).toBe('sonnet');
  });

  it('never undoes over a change someone else made after the save', async () => {
    const server = agentsServer('ended', { now: NOW });
    open(server);
    await press('Move Codex up');
    await screen.findByRole('button', { name: 'Undo' });
    server.elsewhere((list) => { list.entries.pop(); });
    await press('Undo');
    expect((await screen.findByRole('alert')).textContent).toContain('Someone else changed the list after you');
    expect(server.list().entries.map(({ agent }) => agent)).toEqual(['codex']);
  });

  it('offers no test on runners that need an update, and says so', async () => {
    const server = agentsServer('working', { now: NOW, runners: [{ id: 'rn_homelab', name: 'homelab-mini' }, { id: 'rn_build', name: 'buildbox' }] });
    open(server, '/settings', { records: { rn_homelab: { capabilities: [] }, rn_build: { capabilities: [] } } });
    expect(await screen.findAllByText('Needs an update')).toHaveLength(2);
    await press('Add a backup');
    const claude = await screen.findByRole('radio', { name: /Claude Code/ }) as HTMLInputElement;
    expect(claude.disabled).toBe(true);
    expect(claude.closest('label')!.textContent).toContain('homelab-mini and buildbox run a Myco too old to test a login. Update Myco there first.');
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

describe('why a test ended, in words', () => {
  const ended = (reason: string) => testProblem({ id: 't', runnerId: 'r', runnerName: 'mini', loginId: 'l', done: ['agent'], state: 'failed', approve: null, problem: passedAgent(reason, { runner: 'mini' }) }, false)!;

  it('speaks of a login not in use yet, and never blames one Myco could not try', () => {
    expect(ended(loginFailed('claude-code', 'api-key', 'out_of_credit')).text).toBe('The login has no credit left. Add credit with the provider, then test it again. Nothing was changed.');
    expect(ended(loginFailed('claude-code', 'machine-sign-in', 'signed_out')).text).toContain('Run claude, then /login on mini.');
    expect(ended(testFailed('claude-code', 'not_run'))).toMatchObject({ title: 'The test didn’t run', login: false, ran: false });
  });
});

it('keeps a note while its Undo holds the focus, though the pointer has left', () => {
  jest.useFakeTimers();
  try {
    let gone = 0;
    render(<NoteBar words="Codex moved up" onUndo={() => {}} onDone={() => { gone += 1; }} />);
    const undo = screen.getByRole('button', { name: 'Undo' });
    fireEvent.mouseEnter(screen.getByRole('status'));
    fireEvent.focus(undo);
    fireEvent.mouseLeave(screen.getByRole('status'));
    jest.advanceTimersByTime(60_000);
    expect(gone).toBe(0);
    fireEvent.blur(undo);
    jest.advanceTimersByTime(60_000);
    expect(gone).toBe(1);
  } finally { jest.useRealTimers(); }
});

describe('how an entry stands, in words', () => {
  const on = (id: string, state: 'ready' | 'cannot' | 'untested', connected = true): RunnerOnList => ({ id, name: id, connected, ownList: false, waiting: [], agents: [], hands: [], standings: [
    { entryId: 'e', state, since: null, lastWorkedAt: null, takes: state === 'ready' ? ['extract-curate'] : [], problem: state === 'cannot' ? { agent: 'codex', reason: 'agent_missing:codex', words: 'Codex isn’t installed.' } : null }] });
  const entry = { id: 'e', agent: 'codex', loginId: 'l', models: { low: null, default: null, high: null }, efforts: { low: null, default: null, high: null } };
  const words = (...runners: RunnerOnList[]) => { const { chips, problems } = standingOf(entry, runners, { works: true, now: NOW }); return [...chips.map((chip) => chip.words), ...problems]; };

  it('names runners only where they differ, and never calls an untried entry ready', () => {
    expect(words(on('mini', 'ready'), on('mac', 'ready'))).toEqual(['Doing the work']);
    expect(words(on('mini', 'ready'), on('mac', 'cannot'))).toEqual(['Doing the work on mini', 'Can’t run on mac', 'On mac: Codex isn’t installed.']);
    expect(words(on('mini', 'untested'))).toEqual(['Not tried yet']);
    expect(words(on('mini', 'ready', false))).toEqual(['Not known']);
  });

  it('says a login ends from 30 days before, and which runners a notice is about', () => {
    const list = agentsServer('ended', { now: NOW, runners: [{ id: 'rn_1', name: 'mini' }, { id: 'rn_2', name: 'mac' }] }).list();
    const ending = (days: number) => endWords({ ...list.logins[0]!, endsAt: NOW + days * 86_400_000 }, NOW);
    expect(ending(31)).toBeNull();
    expect(ending(29)).toContain('Give it a new one before then.');
    expect(noticeWords(list.notices[0]!, list, NOW).title).not.toContain(' on ');
    expect(noticeWords({ ...list.notices[0]!, waiting: ['canopy-map', 'curate-plans'] }, list, NOW).text).toContain('Updating the code map and curating stale plans wait, because');
    expect(noticeWords({ ...list.notices[0]!, runnerIds: ['rn_2'] }, list, NOW).title).toContain('Codex took over from Claude Code on mac');
    const never = { ...list, runners: list.runners.map((runner) => ({ ...runner, standings: runner.standings.map((each) => ({ ...each, lastWorkedAt: null })) })) };
    expect([list, never].map((each) => noticeWords({ ...each.notices[0]!, kind: 'stopped' }, each, NOW).title)).toEqual(['Myco’s work has stopped', 'No agent can do Myco’s work yet']);
  });
});
