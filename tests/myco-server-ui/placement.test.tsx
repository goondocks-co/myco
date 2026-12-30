/** Who is in which project on every page that shows it, against a server that keeps what it is told. */
import { openSignal } from '@myco-server-worker/core/signals/answer.js';
import { afterEach, expect, it } from 'bun:test';
import { PROJECT_EXIT_REFUSALS, PROJECT_MEMBER_GONE, PROJECT_MEMBER_REFUSALS } from '@goondocks/myco-shared/vocabulary';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { dashboardMe } from '../helpers/dashboard-permissions';
import { rawIdsIn } from '../helpers/raw-ids';

(window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
const ADA = 'mem_q3Vb8xRk2LmT7wYz', LIN = 'mem_Hn5-pC0dJfA9sE_u', SAM = 'mem_Zk2vW9qLp4Ty7NbR', OLD = 'mem_Wq2vW9qLp4Ty7NbX';
const ATLAS = 'proj_a71a5c0e2b9d4f8e6c3a1b7d5e9f0c22', LEDGER = 'proj_1ed9e40c5b6a7f8e9d0c1b2a3f4e5d44', RETIRED = 'proj_5c7a7c40b1c2d3e4f5a6b7c8d9e0f1dd';
const NAMES: Record<string, string> = { [ATLAS]: 'Atlas', [LEDGER]: 'Ledger', [RETIRED]: 'Retired' };
const NOW = Date.now(), DAY = 86_400_000;

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

/** A server whose people are placed: Lin in Atlas and the archived Retired, the removed Olga in Atlas, and Sam, an admin, in none. */
function deployment(phase = 'complete', viewer: { id: string; label: string; role: 'admin' | 'member' } = { id: ADA, label: 'Ada', role: 'admin' }) {
  const held = [[LIN, ATLAS], [LIN, RETIRED], [OLD, ATLAS]].map(([memberId, projectId]) => ({ memberId: memberId!, projectId: projectId!, via: 'upgrade', addedBy: 'mem_harness', addedAt: NOW - 3 * DAY, startRevision: 4 }));
  const answered = { refusal: null as Response | null, dismissedAt: null as number | null, sent: [] as string[], waiting: [] as { memberId: string; projectId: string }[] };
  const member = (id: string, label: string, role: string, over = {}) => ({ id, label, role, effectiveRole: id === ADA ? 'owner' : role, roleRevision: '1', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveMachines: 1, projects: held.filter((row) => row.memberId === id).length, ...over });
  const rows = (keep: (row: typeof held[number]) => boolean) => ({ cursor: null, rows: held.filter(keep).map((row) => ({ ...row, projectName: NAMES[row.projectId], projectArchivedAt: row.projectId === RETIRED ? NOW : null, memberRevokedAt: row.memberId === OLD ? NOW : null })) });
  const facts = () => ({ generation: 2, people: 2, projects: 2, unresolved: 4, endedSignIns: 12, endedCodes: 1 });
  const unresolved: Record<string, object[]> = { sessions: [{ key: [ATLAS, 's 1'], projectId: ATLAS, projectName: 'Atlas' }], project_remotes: [{ key: ['github.com/acme/gadget'], projectId: null, projectName: null }] };
  const answers: Record<string, (url: URL) => unknown> = {
    '/auth/me': () => dashboardMe({ sub: '1', login: 'ada', owner: viewer.id === ADA, member: viewer }),
    '/api/setup': () => ({ scope: 'deployment', complete: true, completedAt: 1 }),
    '/api/projects': () => ({ projects: Object.entries(NAMES).map(([projectId, name]) => ({ projectId, name, createdAt: 0, sessionCount: 1, lastActivityAt: NOW, archivedAt: projectId === RETIRED ? NOW : null, archivedBy: null })) }),
    '/api/members': () => ({ members: [member(ADA, 'Ada', 'admin'), member(LIN, 'Lin', 'member'), member(SAM, 'Sam', 'admin'), member(OLD, 'Olga', 'admin', { revokedAt: NOW, awaitingAdmission: true })] }),
    '/api/placement': () => ({ ...facts(), phase, completedAt: NOW, unresolvedBySource: { sessions: 1, project_remotes: 1, member_credentials: 2, spores: 0 }, dismissedAt: answered.dismissedAt, dismissedBy: answered.dismissedAt && SAM }),
    '/api/placement/unresolved': (url) => ({ rows: unresolved[url.searchParams.get('source')!], cursor: null }),
    '/api/memberships': (url) => rows((row) => !url.searchParams.has('member') || row.memberId === url.searchParams.get('member')),
    '/api/memberships/mine': () => rows((row) => row.memberId === viewer.id),
    [`/api/projects/${ATLAS}/members`]: () => rows((row) => row.projectId === ATLAS),
    [`/api/projects/${RETIRED}/members`]: () => rows((row) => row.projectId === RETIRED),
    '/api/signals': () => ({ items: phase === 'fresh' ? [openSignal('people_in_no_project', { people: 1 }, NOW)] : answered.dismissedAt === null ? [openSignal('people_placed', facts(), NOW)] : answered.waiting, unavailable: [] }),
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'https://s'), add = /^\/api\/projects\/([^/]+)\/members\/([^/]+)$/.exec(url.pathname);
    const waits = answered.waiting.find((item) => url.pathname.startsWith(`/api/projects/${item.projectId}/members/${item.memberId}`));
    if (waits !== undefined) {
      answered.sent.push(`${init?.method} ${url.pathname}`);
      if (answered.refusal !== null) return answered.refusal;
      answered.waiting = answered.waiting.filter((item) => item !== waits);
      return Response.json({});
    }
    const exit = init?.method === 'DELETE' ? /^\/api\/projects\/([^/]+)\/member(?:ship|s\/([^/]+))$/.exec(url.pathname) : null;
    if (exit !== null) {
      answered.sent.push(`DELETE ${url.pathname} ${String(init?.body)}`);
      if (answered.refusal !== null) return answered.refusal;
      held.splice(held.findIndex((row) => row.projectId === exit[1] && row.memberId === (exit[2] ?? viewer.id)), 1);
      return Response.json({ ended: {} });
    }
    if (init?.method === 'PUT' || url.pathname === '/api/placement/dismiss' || url.pathname.endsWith('/role')) {
      answered.sent.push(`${url.pathname} ${String(init?.body)}`);
      if (answered.refusal !== null) return answered.refusal;
      if (add) held.push({ memberId: add[2]!, projectId: add[1]!, via: 'add', addedBy: ADA, addedAt: NOW, startRevision: 5 });
      else answered.dismissedAt = NOW;
      return Response.json({});
    }
    const answer = answers[url.pathname];
    return answer === undefined ? new Response(null, { status: 404 }) : Response.json(answer(url));
  }) as typeof fetch;
  return answered;
}

function mount(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  return client;
}
async function manage(name: string, action: string) {
  const row = (await within(await screen.findByRole('list', { name: 'Members' })).findByText(name, { selector: '.font-medium' })).closest('li')!;
  fireEvent.keyDown(await within(row).findByRole('button', { name: 'Manage' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
  return screen.findByRole('dialog');
}
const press = (within_: HTMLElement, name: string) => fireEvent.click(within(within_).getByRole('button', { name }));
const refused = (status: number, error: string) => Response.json({ error, reason: 'x' }, { status });

it('adds a person from their menu, keeping a refusal in the dialog, and counts their projects', async () => {
  const server = deployment();
  mount('/settings/people');
  const people = await screen.findByRole('list', { name: 'Members' });
  await waitFor(() => expect(people.textContent).toContain('in 2 projects'));
  expect(people.textContent).toContain('in no project');
  expect(screen.getByRole('link', { name: /Review who is in which project/ }).getAttribute('href')).toBe('/settings/people/projects');
  let dialog = await manage('Lin', 'Projects');
  expect(within(await within(dialog).findByRole('list', { name: 'Projects' })).getAllByRole('listitem').map((row) => row.textContent)).toEqual([
    'AtlasPlaced by Myco from recorded work 3 days agoRemove', 'Retired (archived)Placed by Myco from recorded work 3 days agoRemove']);
  press(dialog, 'Add to a project');
  dialog = await screen.findByRole('dialog', { name: 'Add to a project' });
  fireEvent.click(await within(dialog).findByRole('combobox', { name: /^Project/ }));
  expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual(['Atlas', 'Ledger']);
  fireEvent.click(screen.getByRole('option', { name: 'Ledger' }));
  for (const [answer, words] of [[refused(409, 'member_changed'), PROJECT_MEMBER_REFUSALS.member_changed], [refused(404, 'not_found'), PROJECT_MEMBER_GONE]] as const) {
    server.refusal = answer;
    press(dialog, 'Add');
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe(words));
  }
  server.refusal = null;
  press(dialog, 'Add');
  await waitFor(() => expect(people.textContent).toContain('in 3 projects'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(new Set(server.sent)).toEqual(new Set([`/api/projects/${LEDGER}/members/${LIN} {}`]));
});

it('reviews a placement: who is in none, who was placed where, what was not matched, and who dismissed it', async () => {
  const server = deployment();
  mount('/settings/people/projects');
  const alone = await screen.findByRole('group', { name: 'People in no project' });
  expect(alone.textContent).toMatch(/Ada.*Sam/);
  expect(alone.textContent).not.toContain('Lin');
  expect((await screen.findByRole('list', { name: 'Lin: projects' })).textContent).toContain('Retired (archived)');
  expect(screen.getByText('Myco placed 2 people in 2 projects')).toBeTruthy();
  expect(screen.getByText(/4 records couldn’t be matched to a person\. Every machine needs a new sign-in: 12 earlier sign-ins and 1 unused code were ended\./)).toBeTruthy();

  const unmatched = screen.getByRole('group', { name: 'Records Myco couldn’t match' });
  expect(unmatched.textContent).not.toContain('Spores');
  expect(within(unmatched).getByRole('link', { name: 'See the machines' }).getAttribute('href')).toBe('/settings/people#machines');
  press(unmatched, 'Repository addresses (1)');
  await within(unmatched).findByText('github.com/acme/gadget');
  press(unmatched, 'Repository addresses (1)');
  press(unmatched, 'Sessions (1)');
  expect((await within(unmatched).findByRole('link', { name: 'Open' })).getAttribute('href')).toBe(`/p/${ATLAS}/sessions/s%201`);
  press(unmatched, 'Add someone');
  const dialog = await screen.findByRole('dialog');
  expect((await within(dialog).findByRole('combobox', { name: /^Project/ })).textContent).toContain('Atlas');
  press(dialog, 'Cancel');
  expect(rawIdsIn(document.body)).toEqual([]);

  server.refusal = refused(409, 'placement_changed');
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect((await screen.findByRole('alert')).textContent).toBe('A new placement started. Review it before dismissing.');
  server.refusal = null;
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(await screen.findByText(/^Dismissed .* by Sam$/)).toBeTruthy();
  expect(new Set(server.sent)).toEqual(new Set(['/api/placement/dismiss {"generation":2}']));
});

it('asks an admin about each person whose work is held, and adds or dismisses them there', async () => {
  const server = deployment();
  server.dismissedAt = NOW;
  const item = (memberId: string, memberLabel: string | null) => openSignal('person_held', { memberId, memberLabel, projectId: LEDGER, projectName: 'Ledger', since: NOW - DAY, latestAt: NOW }, NOW);
  server.waiting = [item(LIN, 'Lin'), item(SAM, SAM)];
  mount('/');
  const row = async (title: string) => within((await screen.findByText(title)).closest('li')!);
  const lin = await row('Lin isn’t in Ledger, so their work there is held');
  expect(lin.getByText(/^Held since .* Their machine keeps it for up to 7 days, and only up to a limit\./)).toBeTruthy();
  expect(rawIdsIn(document.body)).toEqual([]);
  server.refusal = refused(409, 'project_archived');
  fireEvent.click(lin.getByRole('button', { name: 'Add to project' }));
  expect((await lin.findByRole('alert')).textContent).toBe(PROJECT_MEMBER_REFUSALS.project_archived);
  server.refusal = null;
  fireEvent.click(lin.getByRole('button', { name: 'Add to project' }));
  await waitFor(() => expect(screen.queryByText(/^Lin isn’t in/)).toBeNull());
  fireEvent.click((await row('A teammate isn’t in Ledger, so their work there is held')).getByRole('button', { name: 'Dismiss' }));
  await waitFor(() => expect(screen.queryByText(/so their work there is held/)).toBeNull());
  expect(server.sent).toEqual([...Array(2).fill(`PUT /api/projects/${LEDGER}/members/${LIN}`), `POST /api/projects/${LEDGER}/members/${SAM}/held-work/dismiss`]);
});

it('takes a person out from the project’s people and from their own projects, saying what happens and keeping a refusal in the dialog', async () => {
  const server = deployment();
  mount(`/p/${ATLAS}/settings`);
  const people = await screen.findByRole('group', { name: 'People' });
  await within(people).findByText('Lin');
  // Nobody is offered to take out a person the server already removed.
  expect(within(people).getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent).filter((name) => name?.startsWith('Remove'))).toEqual(['Remove Lin']);
  press(people, 'Remove Lin');
  let dialog = await screen.findByRole('dialog', { name: 'Remove Lin from Atlas?' });
  for (const said of [/stop seeing this project at once/, /machines stop sending/, /already sent stays/, /admin can add them again/]) expect(dialog.textContent).toMatch(said);
  server.refusal = refused(409, 'revision_conflict');
  press(dialog, 'Remove from project');
  await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe(PROJECT_EXIT_REFUSALS.revision_conflict));
  server.refusal = null;
  press(dialog, 'Remove from project');
  await waitFor(() => expect(within(people).queryByText('Lin')).toBeNull());
  expect(screen.queryByRole('dialog')).toBeNull();
  cleanup();

  mount('/settings/people');
  dialog = await manage('Lin', 'Projects');
  fireEvent.click(await within(dialog).findByRole('button', { name: 'Remove from Retired' }));
  dialog = await screen.findByRole('dialog', { name: 'Remove Lin from Retired?' });
  expect(dialog.textContent).toMatch(/once the project is unarchived/);
  press(dialog, 'Remove from project');
  await waitFor(() => expect(screen.getByRole('list', { name: 'Members' }).textContent).toContain('Lin · MemberSigns in with GitHub · 1 machine · in no project'));
  expect(new Set(server.sent)).toEqual(new Set([ATLAS, RETIRED].map((project) => `DELETE /api/projects/${project}/members/${LIN} {"startRevision":4}`)));
});

it('says an admin taken out still sees the project', async () => {
  const server = deployment();
  mount('/settings/people');
  let dialog = await manage('Sam', 'Projects');
  press(dialog, 'Add to a project');
  dialog = await screen.findByRole('dialog', { name: 'Add to a project' });
  fireEvent.click(await within(dialog).findByRole('combobox', { name: /^Project/ }));
  fireEvent.click(await screen.findByRole('option', { name: 'Atlas' }));
  press(dialog, 'Add');
  await waitFor(() => expect(server.sent).toHaveLength(1));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  dialog = await manage('Sam', 'Projects');
  fireEvent.click(await within(dialog).findByRole('button', { name: 'Remove from Atlas' }));
  dialog = await screen.findByRole('dialog', { name: 'Remove Sam from Atlas?' });
  expect(dialog.textContent).toMatch(/They are an admin, so they still see this project/);
  expect(dialog.textContent).not.toMatch(/stop seeing/);
});

it('lists a member their own projects and lets them leave one, with what to do first', async () => {
  const server = deployment('complete', { id: LIN, label: 'Lin', role: 'member' });
  mount('/settings/people');
  const mine = await screen.findByRole('group', { name: 'Your projects' });
  await within(mine).findByText('Atlas');
  expect(within(mine).getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Leave Atlas', 'Leave Retired']);
  press(mine, 'Leave Atlas');
  const dialog = await screen.findByRole('dialog', { name: 'Leave Atlas?' });
  expect(dialog.textContent).toMatch(/You stop seeing this project at once.*To delete sessions that are only yours, do that first/);
  expect(within(dialog).getByRole('link', { name: 'do that first' }).getAttribute('href')).toBe(`/p/${ATLAS}/sessions`);
  press(dialog, 'Leave project');
  await waitFor(() => expect(within(mine).queryByText('Atlas')).toBeNull());
  expect(server.sent).toEqual([`DELETE /api/projects/${ATLAS}/membership {"startRevision":4}`]);
});
