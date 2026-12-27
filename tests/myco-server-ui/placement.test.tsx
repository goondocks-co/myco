/** Who is in which project on every page that shows it, against a server that keeps what it is told. */
import { afterEach, expect, it } from 'bun:test';
import { PLACEMENT_UNFINISHED, PROJECT_MEMBER_GONE, PROJECT_MEMBER_REFUSALS } from '@goondocks/myco-shared/vocabulary';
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
function deployment(phase = 'complete') {
  const held = [[LIN, ATLAS], [LIN, RETIRED], [OLD, ATLAS]].map(([memberId, projectId]) => ({ memberId: memberId!, projectId: projectId!, via: 'upgrade', addedBy: 'mem_harness', addedAt: NOW - 3 * DAY }));
  const answered = { refusal: null as Response | null, dismissedAt: null as number | null, sent: [] as string[], waiting: [] as { memberId: string; projectId: string }[] };
  const member = (id: string, label: string, role: string, over = {}) => ({ id, label, role, effectiveRole: id === ADA ? 'owner' : role, roleRevision: '1', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveMachines: 1, projects: held.filter((row) => row.memberId === id).length, ...over });
  const rows = (keep: (row: typeof held[number]) => boolean) => ({ cursor: null, rows: held.filter(keep).map((row) => ({ ...row, projectName: NAMES[row.projectId], projectArchivedAt: row.projectId === RETIRED ? NOW : null, memberRevokedAt: row.memberId === OLD ? NOW : null })) });
  const facts = () => ({ generation: 2, people: 2, projects: 2, unresolved: 4, endedSignIns: 12, endedCodes: 1 });
  const unresolved: Record<string, object[]> = { sessions: [{ key: [ATLAS, 's 1'], projectId: ATLAS, projectName: 'Atlas' }], project_remotes: [{ key: ['github.com/acme/gadget'], projectId: null, projectName: null }] };
  const answers: Record<string, (url: URL) => unknown> = {
    '/auth/me': () => dashboardMe({ sub: '1', login: 'ada', owner: true, member: { id: ADA, label: 'Ada', role: 'admin' } }),
    '/api/setup': () => ({ scope: 'deployment', complete: true, completedAt: 1 }),
    '/api/projects': () => ({ projects: Object.entries(NAMES).map(([projectId, name]) => ({ projectId, name, createdAt: 0, sessionCount: 1, lastActivityAt: NOW, archivedAt: projectId === RETIRED ? NOW : null, archivedBy: null })) }),
    '/api/members': () => ({ members: [member(ADA, 'Ada', 'admin'), member(LIN, 'Lin', 'member'), member(SAM, 'Sam', 'admin'), member(OLD, 'Olga', 'admin', { revokedAt: NOW, awaitingAdmission: true })] }),
    '/api/placement': () => ({ ...facts(), phase, completedAt: NOW, unresolvedBySource: { sessions: 1, project_remotes: 1, member_credentials: 2, spores: 0 }, dismissedAt: answered.dismissedAt, dismissedBy: answered.dismissedAt && SAM }),
    '/api/placement/unresolved': (url) => ({ rows: unresolved[url.searchParams.get('source')!], cursor: null }),
    '/api/memberships': (url) => rows((row) => !url.searchParams.has('member') || row.memberId === url.searchParams.get('member')),
    [`/api/projects/${ATLAS}/members`]: () => rows((row) => row.projectId === ATLAS),
    [`/api/projects/${RETIRED}/members`]: () => rows((row) => row.projectId === RETIRED),
    '/api/attention': () => ({ items: phase === 'fresh' ? [{ kind: 'people_in_no_project', tone: 'warn', people: 1 }] : answered.dismissedAt === null ? [{ kind: 'people_placed', tone: 'warn', ...facts() }] : answered.waiting, unavailable: [] }),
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
    if (init?.method === 'PUT' || url.pathname === '/api/placement/dismiss' || url.pathname.endsWith('/role')) {
      answered.sent.push(`${url.pathname} ${String(init?.body)}`);
      if (answered.refusal !== null) return answered.refusal;
      if (add) held.push({ memberId: add[2]!, projectId: add[1]!, via: 'add', addedBy: ADA, addedAt: NOW });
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
async function pick(dialog: HTMLElement, label: string, option: string) {
  fireEvent.click(within(dialog).getByRole('combobox', { name: new RegExp(`^${label}`) }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
}
const press = (within_: HTMLElement, name: string) => fireEvent.click(within(within_).getByRole('button', { name }));
const refused = (status: number, error: string) => Response.json({ error, reason: 'x' }, { status });

it('shows nothing of who is in which project until everyone has been placed', async () => {
  deployment('pending');
  mount('/settings/people');
  const people = await screen.findByRole('list', { name: 'Members' });
  fireEvent.keyDown(within(people).getAllByRole('button', { name: 'Manage' })[0]!, { key: 'Enter' });
  expect(within(await screen.findByRole('menu')).queryByRole('menuitem', { name: 'Projects' })).toBeNull();
  expect(people.textContent).not.toContain('project');
  expect(screen.queryByRole('link', { name: /Review who is in which project/ })).toBeNull();
  cleanup();
  const client = mount(`/p/${ATLAS}/settings`);
  await screen.findByRole('heading', { level: 1, name: 'Project settings' });
  await waitFor(() => expect([client.getQueryState(['placement'])?.status, client.isFetching()]).toEqual(['success', 0]));
  expect(screen.queryByRole('button', { name: 'Add a person' })).toBeNull();
  expect(screen.queryByText(/who is in it/)).toBeNull();
  cleanup();
  mount('/settings/people/projects');
  expect(await screen.findByText('Myco hasn’t placed people in projects on this server yet.')).toBeTruthy();
});

it('shows who is in which project on a server that never had anyone to place', async () => {
  deployment('fresh');
  mount('/settings/people');
  expect(await screen.findByRole('link', { name: /Review who is in which project/ })).toBeTruthy();
  expect((await screen.findByRole('list', { name: 'Members' })).textContent).toContain('in no project');
  cleanup();
  mount(`/p/${ATLAS}/settings`);
  expect(await screen.findByRole('button', { name: 'Add a person' })).toBeTruthy();
  expect(screen.getByText(/People outside it can’t see it, except admins\./)).toBeTruthy();
  cleanup();
  mount('/settings/people/projects');
  expect((await screen.findByRole('group', { name: 'People in no project' })).textContent).toMatch(/Ada.*Sam/);
  expect(screen.queryByText(/^Myco placed/)).toBeNull();
  cleanup();
  mount('/');
  expect((await screen.findAllByText('1 person is in no project')).length).toBeGreaterThan(0);
  expect(screen.getAllByRole('link', { name: /^Add to a project/ })[0]!.getAttribute('href')).toBe('/settings/people/projects');
});

it('adds a person from their menu, keeping a refusal in the dialog, and counts their projects', async () => {
  const server = deployment();
  mount('/settings/people');
  const people = await screen.findByRole('list', { name: 'Members' });
  await waitFor(() => expect(people.textContent).toContain('in 2 projects'));
  expect(people.textContent).toContain('in no project');
  expect(screen.getByRole('link', { name: /Review who is in which project/ }).getAttribute('href')).toBe('/settings/people/projects');
  let dialog = await manage('Lin', 'Projects');
  expect(within(await within(dialog).findByRole('list', { name: 'Projects' })).getAllByRole('listitem').map((row) => row.textContent)).toEqual([
    'AtlasPlaced by Myco from recorded work 3 days ago', 'Retired (archived)Placed by Myco from recorded work 3 days ago']);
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

it('says what a role change means for a person’s projects, and that one waits while people are placed', async () => {
  const server = deployment();
  mount('/settings/people');
  expect((await manage('Lin', 'Make admin')).textContent).toContain('Making someone an admin opens every project to them.');
  press(screen.getByRole('dialog'), 'Cancel');
  const demoting = await manage('Sam', 'Make member');
  await waitFor(() => expect(demoting.textContent).toContain('They are in no project, so they will see none until you add them to one.'));
  server.refusal = refused(409, 'placement_unfinished');
  fireEvent.click(within(demoting).getByRole('checkbox'));
  press(demoting, 'Make member');
  expect((await within(demoting).findByRole('alert')).textContent).toBe(PLACEMENT_UNFINISHED);
  press(demoting, 'Cancel');
  fireEvent.click(screen.getByRole('button', { name: 'Re-admit' }));
  const returning = await screen.findByRole('dialog', { name: 'Re-admit Olga?' });
  await waitFor(() => expect(returning.textContent).toContain('Projects they come back to: Atlas.'));
  expect(returning.textContent).toContain('opens every project');
});

it('adds a person on a project’s settings with that project picked, and not to an archived one', async () => {
  const server = deployment();
  mount(`/p/${ATLAS}/settings`);
  const people = await screen.findByRole('group', { name: 'People' });
  await waitFor(() => expect(people.textContent).toContain('Olga'));
  expect(people.textContent).toContain('removed from this server');
  expect(screen.getByText(/who is in it/)).toBeTruthy();
  press(people, 'Add a person');
  const dialog = await screen.findByRole('dialog');
  expect((await within(dialog).findByRole('combobox', { name: /^Project/ })).textContent).toContain('Atlas');
  await pick(dialog, 'Person', 'Sam');
  press(dialog, 'Add');
  await waitFor(() => expect(people.textContent).toMatch(/SamAdded .* by Ada/));
  expect(server.sent).toEqual([`/api/projects/${ATLAS}/members/${SAM} {}`]);
  cleanup();
  mount(`/p/${RETIRED}/settings`);
  await screen.findByText('Unarchive this project to add people.');
  expect((screen.getByRole('button', { name: 'Add a person' }) as HTMLButtonElement).disabled).toBe(true);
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

it('offers a placement’s review and its dismissal where things need an admin', async () => {
  const server = deployment();
  mount('/');
  expect((await screen.findAllByRole('link', { name: /^Review/ }))[0]!.getAttribute('href')).toBe('/settings/people/projects');
  fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]!);
  await waitFor(() => expect(screen.queryByText('Myco placed 2 people in 2 projects')).toBeNull());
  expect(server.sent).toEqual(['/api/placement/dismiss {"generation":2}']);
});

it('asks an admin about each person whose work is held, and adds or dismisses them there', async () => {
  const server = deployment();
  server.dismissedAt = NOW;
  const item = (memberId: string, memberLabel: string | null) => ({ kind: 'person_held', tone: 'warn', memberId, memberLabel, projectId: LEDGER, projectName: 'Ledger', since: NOW - DAY, latestAt: NOW });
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
