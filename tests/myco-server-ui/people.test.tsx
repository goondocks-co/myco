import { MACHINE_SETTINGS_CONTROLS } from '@goondocks/myco-shared/setup-guidance';
/**
 * Settings › People and machines and each machine's page: machines named
 * without ids, Myco's own account kept out of the people and named "Myco", and
 * a member's own machines with no admin route asked for a member.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, describe, expect, it } from 'bun:test';
import { INVITE_CONTROLS } from '@goondocks/myco-shared/member-protocol';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { matchRoute } from '@myco-server-worker/routes.js';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { canRename, NAME_MAX, nameProblem } from '../../packages/myco-server/ui/src/features/admin/people/rename';
import { displayName, DISPLAY_NAME_MAX as SERVER_NAME_MAX } from '@myco-server-worker/api/display-name.js';
import type { CredentialRow } from '../../packages/myco-server/ui/src/features/admin/wire';
import { rawIdsIn } from '../helpers/raw-ids';
import { machineRows } from './machine-fixtures';

(window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

const ADA = 'mem_q3Vb8xRk2LmT7wYz';
const LIN = 'mem_Hn5-pC0dJfA9sE_u';
const ROE = 'mem_Zk2vW9qLp4Ty7NbR';
const PROJECT = 'proj_6d79636f3a3e1c0b8a2f4e7d9c150a11';
const SESSION = '2f1c9a4e-7b3d-4c8a-9e61-0d5f3a2b7c19';
const NOW_MS = Date.now();
const DAY = 86_400_000;

const member = (id: string, label: string, over: Record<string, unknown> = {}) => ({
  id, label, role: 'member', linked: true, createdAt: NOW_MS - 30 * DAY, revokedAt: null, revokedBy: null, liveCredentials: 1, ...over,
});
const MEMBERS = { members: [
  member(ADA, 'Ada', { role: 'admin' }),
  // Joined without naming themselves: the label is the id, as join records it.
  member(LIN, LIN),
  member('mem_harness', 'harness', { role: 'admin' }),
  member(ROE, 'Roe', { revokedAt: NOW_MS - 2 * DAY, revokedBy: 'mem_harness' }),
] };

const credential = (over: Partial<CredentialRow> = {}): CredentialRow => ({
  id: 'mt_Xr4pQ9sLw2Ze8KbN', memberId: ADA, machineId: 'ada_5a2d54af', runtimeLabel: 'Ada’s MacBook', expiresAt: NOW_MS + DAY, revokedAt: null, revokedBy: null,
  bytesWritten: 2_097_152, lineageRoot: 'mt_Xr4pQ9sLw2Ze8KbN', lineageStartedAt: NOW_MS - DAY, firstUsedAt: null, live: true, purpose: 'person', ...over,
});

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

function server(routes: Record<string, (init?: RequestInit, url?: URL) => Response>): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    asked.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    return routes[url.pathname]?.(init, url) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return asked;
}

function mount(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
}

const me = (id: string, label: string, role: 'admin' | 'member') => ({ sub: '1', login: 'someone', member: { id, label, role } });

function deployment(viewer: ReturnType<typeof me>, credentials: CredentialRow[], extra: Record<string, (init?: RequestInit, url?: URL) => Response> = {}) {
  const visible = (rows: CredentialRow[]) => machineRows(rows.filter((c) => viewer.member.role === 'admin' || c.memberId === viewer.member.id));
  const machineAnswer = (rows: CredentialRow[]) => ({ machines: visible(rows), cursor: null });
  const shown = new Set(visible(credentials).map((row) => row.machineId));
  const one = Object.fromEntries(machineRows(credentials).map((row) => [`/api/machines/${row.machineId}`, () => Response.json({ machine: shown.has(row.machineId) ? row : null, contactFacts: 'ready' })]));
  return server({
    '/api/runners': () => Response.json({ observedAt: NOW_MS, runners: [], queue: { observedAt: NOW_MS, count: 0, oldestAt: null, reasons: [], nativeNeedsRunner: false }, cursor: null }),
    '/api/runners/removed': () => Response.json({ runners: [], cursor: null }),
    '/api/uncaptured': () => Response.json({ items: [], groups: [], remoteless: [], waiting: { repositories: 0, losing: 0 }, cursor: null }),
    ...one,
    '/auth/me': () => Response.json(dashboardMe(viewer)),
    '/api/projects': () => Response.json({ projects: [{ projectId: PROJECT, name: 'Myco', createdAt: 0, sessionCount: 1, lastActivityAt: NOW_MS, archivedAt: null, archivedBy: null }] }),
    '/api/members': () => Response.json(MEMBERS),
    '/api/placement': () => Response.json({ phase: 'fresh' }),
    '/api/enrollment': () => Response.json({ invitations: [{ id: 'en_Pq8sT3vW', memberId: LIN, createdBy: 'mem_harness', createdAt: NOW_MS, expiresAt: NOW_MS + 3_600_000, role: 'member', projectId: null }] }),
    '/api/status': () => Response.json({ schema: { expected: 1, found: 1, matches: true }, target: 'bun', capabilities: [], projects: [], workers: { available: true, workersBusy: 0, runsQueued: 0, recentWithinMs: 90_000, fleet: [] } }),
    '/api/credentials': (_init, url) => Response.json({ rows: url?.searchParams.get('purpose') === 'run' ? [] : credentials.filter((c) => viewer.member.role === 'admin' || c.memberId === viewer.member.id), cursor: null }),
    '/api/machines': () => Response.json(machineAnswer(credentials)),
    ...extra,
  });
}

/** The requests among `asked` that reach a route only an admin is admitted to. */
const adminRequests = (asked: readonly string[]): string[] => asked.filter((line) => {
  const [method, pathname] = line.split(' ') as [string, string];
  const matched = matchRoute(method, pathname);
  return matched !== null && matched.route.auth === 'session' && matched.route.authority === 'admin';
});

const PEOPLE = '/settings/people';
const machinePage = (machineId: string) => `/settings/people/machines/${machineId}`;
const machinesGroup = () => screen.findByRole('group', { name: 'Machines' });

describe('People and machines', () => {
  it('shows an administrator who is not the owner the recorded Owner without the owner’s controls, and a member the names alone', async () => {
    const owned = { members: MEMBERS.members.map((row) => ({ ...row, role: 'admin', linked: false, effectiveRole: row.id === ADA ? 'owner' : 'admin' })) };
    deployment(me(LIN, 'Lin', 'admin'), [], { '/api/members': () => Response.json(owned) });
    mount(PEOPLE);
    const people = await screen.findByRole('list', { name: 'Members' });
    const ada = within(people).getAllByRole('listitem').find((item) => item.textContent?.includes('Ada'))!;
    expect(ada.textContent).toContain('Owner');
    expect(within(ada).getAllByRole('button').map((button) => button.textContent)).toEqual(['Projects']);
    // Nobody here is a member, the only person another admin may add a machine for: their own is approved by its code.
    const machines = await machinesGroup();
    expect(within(machines).queryByRole('button', { name: INVITE_CONTROLS.button })).toBeNull();
    expect(machines.textContent).toContain(`run myco login ${window.location.origin} on it and approve its code`);
    cleanup();

    const asked = deployment(me(LIN, 'Lin', 'member'), [], { '/api/members': () => Response.json({ members: [{ id: ADA, label: 'Ada' }, { id: LIN, label: 'Lin' }], cursor: null }) });
    mount(PEOPLE);
    const names = await screen.findByRole('list', { name: 'Members' });
    expect(within(names).getAllByRole('listitem').map((item) => item.lastElementChild!.textContent)).toEqual(['Ada', 'Lin']);
    expect(within(names).queryByRole('button')).toBeNull();
    expect(adminRequests(asked)).toEqual([]);
  });

  it('leaves Myco\'s own account out of the people, names it "Myco", and shows no raw id anywhere', async () => {
    deployment(me(ADA, 'Ada', 'admin'), [
      credential(),
      credential({ id: 'mt_Lq2wE4rT6yU8iO0p', lineageRoot: 'mt_Lq2wE4rT6yU8iO0p', memberId: LIN, machineId: 'lin_77aa00bb', runtimeLabel: null }),
    ]);
    mount(PEOPLE);
    const people = await screen.findByRole('list', { name: 'Members' });
    expect(within(people).getAllByRole('listitem').map((li) => li.querySelector('.font-medium')?.firstChild?.textContent)).toEqual(['Ada', 'A teammate']);
    expect(people.textContent).not.toMatch(/harness|Myco/);
    // Myco's account appears only by its name: who made an invitation, and who removed a member.
    expect(await screen.findByText(/^by Myco · expires in (59|60)m$/)).toBeTruthy();
    expect(screen.getByText('A machine for a teammate')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Removed (1)' }));
    expect((await screen.findByRole('list', { name: 'Removed members' })).textContent).toMatch(/Roe.*Removed 2 days ago by Myco/);
    const machines = await machinesGroup();
    await waitFor(() => expect(machines.textContent).toContain('A machine'));
    expect(machines.textContent).toContain('A teammate’s');
    expect(rawIdsIn(document.body)).toEqual([]);
  });

  it('adds a machine for a member from their menu, with that member picked', async () => {
    deployment(me(ADA, 'Ada', 'admin'), [credential()]);
    mount(PEOPLE);
    const teammate = (await screen.findByText('A teammate', { selector: '.font-medium' })).closest('li')!;
    fireEvent.keyDown(within(teammate).getByRole('button', { name: 'Manage' }), { key: 'Enter' });
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: `${INVITE_CONTROLS.button} for them` }));
    const dialog = await screen.findByRole('dialog', { name: INVITE_CONTROLS.button });
    expect(within(dialog).getByRole('combobox', { name: new RegExp(`^${INVITE_CONTROLS.field}(?::|$)`) }).textContent).toContain('A teammate');
  });

  it('names a person from their menu, for everyone who reads the page after', async () => {
    const members = { members: MEMBERS.members.map((row) => ({ ...row })) };
    const sent: unknown[] = [];
    deployment(me(ADA, 'Ada', 'admin'), [credential()], {
      '/api/members': () => Response.json(members),
      [`/api/members/${LIN}`]: (init) => {
        const { name } = JSON.parse(String(init?.body)) as { name: string };
        sent.push(init?.method, name);
        members.members.find((row) => row.id === LIN)!.label = name;
        return Response.json({ memberId: LIN, name });
      },
    });
    mount(PEOPLE);
    const teammate = (await screen.findByText('A teammate', { selector: '.font-medium' })).closest('li')!;
    fireEvent.keyDown(within(teammate).getByRole('button', { name: 'Manage' }), { key: 'Enter' });
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Rename' }));
    const field = within(await screen.findByRole('dialog')).getByRole('textbox') as HTMLInputElement;
    // Nobody named them, so there is no name to start from.
    expect(field.value).toBe('');
    fireEvent.change(field, { target: { value: 'Lin Ortega ' } });
    fireEvent.submit(field.closest('form')!);
    expect(await screen.findByText('Lin Ortega', { selector: '.font-medium' })).toBeTruthy();
    expect(sent).toEqual(['PATCH', 'Lin Ortega']);
  });

  it('shows which agents need something, and what a machine wrote: what, where and when, with its session linked and no id shown', async () => {
    deployment(me(ADA, 'Ada', 'admin'), [credential()], {
      '/api/machines/ada_5a2d54af/activity': () => Response.json({ rows: [
        { eventId: 'ev_1', projectId: PROJECT, sessionId: SESSION, kind: 'prompt', createdAt: NOW_MS - 5 * 60_000, receivedAt: NOW_MS },
        { eventId: 'ev_2', projectId: 'proj_ffffffffffffffffffffffffffffffff', sessionId: SESSION, kind: 'mystery', createdAt: NOW_MS - 2 * 3_600_000, receivedAt: NOW_MS },
        { eventId: 'ev_3', projectId: PROJECT, sessionId: SESSION, kind: 'session.start', createdAt: NOW_MS - 3 * 3_600_000, receivedAt: NOW_MS },
      ], cursor: null }),
      '/api/status': () => Response.json({ schema: { expected: 1, found: 1, matches: true }, target: 'bun', capabilities: [], projects: [], harnesses: [
        { id: 'claude-code', state: 'ready' }, { id: 'codex', state: 'trust_required', action: 'Approve its hooks.' }, { id: 'opencode', state: 'binary_missing', action: 'Install it again.' },
      ].map((row) => ({ provisioned: true, machineId: 'ada_5a2d54af', machineName: null, ...row })) }),
    });
    mount(machinePage('ada_5a2d54af'));
    expect(await screen.findByText('2 of 3 agents set up, as it reported')).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Agents to look at on it' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['OpenCode on this machine: Install it again.']);
    fireEvent.click(await screen.findByRole('button', { name: 'What it sent' }));
    const dialog = await screen.findByRole('dialog', { name: 'What Ada’s MacBook wrote' });
    const rows = await within(dialog).findByRole('list', { name: 'What it wrote' });
    expect(within(rows).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'PromptMyco · 5 min agoOpen session', 'Something elseA project · 2 h agoOpen session', 'Session startedMyco · 3 h agoOpen session',
    ]);
    expect(within(rows).getAllByRole('link', { name: 'Open session' })[0]!.getAttribute('href')).toBe(`/p/${PROJECT}/sessions/${SESSION}`);
    expect(dialog.textContent).toContain('2.0 MB in all');
    expect(rawIdsIn(dialog)).toEqual([]);
  });

  it('shows a machine from one summary read and pages its merged activity with one request at a time', async () => {
    const history = Array.from({ length: 5_000 }, (_, i) => credential({ id: `past_${i}`, lineageRoot: `past_${i}` }));
    const credentialPurposes: Array<string | null> = [];
    const events = Array.from({ length: 55 }, (_, i) => ({
      eventId: `event_${i}`, projectId: PROJECT, sessionId: SESSION, kind: 'prompt', createdAt: NOW_MS - i, receivedAt: NOW_MS - i,
    }));
    const asked = deployment(me(ADA, 'Ada', 'admin'), [credential()], {
      '/api/credentials': (_init, url) => {
        credentialPurposes.push(url?.searchParams.get('purpose') ?? null);
        const start = Number(url?.searchParams.get('cursor') ?? 0);
        return Response.json({ rows: history.slice(start, start + 50), cursor: start + 50 < history.length ? String(start + 50) : null });
      },
      '/api/machines/ada_5a2d54af/activity': (_init, url) => {
        const start = Number(url?.searchParams.get('cursor') ?? 0);
        return Response.json({ rows: events.slice(start, start + 50), cursor: start + 50 < events.length ? String(start + 50) : null });
      },
    });
    mount(machinePage('ada_5a2d54af'));
    fireEvent.click(await screen.findByRole('button', { name: 'What it sent' }));
    expect(asked.filter((line) => line === 'GET /api/machines/ada_5a2d54af')).toHaveLength(1);
    expect(credentialPurposes).not.toContain('person');
    const dialog = await screen.findByRole('dialog', { name: 'What Ada’s MacBook wrote' });
    await waitFor(() => expect(within(dialog).getAllByRole('listitem')).toHaveLength(50));
    expect(asked.filter((line) => line === 'GET /api/machines/ada_5a2d54af/activity')).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(within(dialog).getAllByRole('listitem')).toHaveLength(55));
    expect(asked.filter((line) => line === 'GET /api/machines/ada_5a2d54af/activity')).toHaveLength(2);
  });

  it('keeps the first machine activity page with an error and retry when the next page fails', async () => {
    let failNext = true;
    deployment(me(ADA, 'Ada', 'admin'), [credential()], {
      '/api/machines/ada_5a2d54af/activity': (_init, url) => url?.searchParams.has('cursor')
        ? failNext ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json({ rows: [
          { eventId: 'ev_2', projectId: PROJECT, sessionId: SESSION, kind: 'response', createdAt: NOW_MS - 2, receivedAt: NOW_MS - 2 },
        ], cursor: null })
        : Response.json({ rows: [{ eventId: 'ev_1', projectId: PROJECT, sessionId: SESSION, kind: 'prompt', createdAt: NOW_MS - 1, receivedAt: NOW_MS - 1 }], cursor: '2:next' }),
    });
    mount(machinePage('ada_5a2d54af'));
    fireEvent.click(await screen.findByRole('button', { name: 'What it sent' }));
    const dialog = await screen.findByRole('dialog', { name: 'What Ada’s MacBook wrote' });
    await within(dialog).findByText('Prompt');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Show more' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Couldn’t refresh it.');
    expect(within(dialog).getByText('Prompt')).toBeTruthy();
    failNext = false;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
    await within(dialog).findByText('Reply');
  });

  it('keeps a cached machine summary visible with an error and retry when the next page fails', async () => {
    let failNext = true;
    const ada = credential();
    const lin = credential({ id: 'mt_Lq2wE4rT6yU8iO0p', lineageRoot: 'mt_Lq2wE4rT6yU8iO0p', memberId: LIN, machineId: 'lin_77aa00bb', runtimeLabel: 'Lin’s build box' });
    deployment(me(ADA, 'Ada', 'admin'), [ada], {
      '/api/machines': (_init, url) => url?.searchParams.has('cursor')
        ? failNext ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json({ machines: machineRows([lin]), cursor: null })
        : Response.json({ machines: machineRows([ada]), cursor: '1:ada_5a2d54af' }),
    });
    mount(PEOPLE);
    const machines = await machinesGroup();
    await within(machines).findByText('Ada’s MacBook');
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect((await screen.findByRole('alert')).textContent).toContain('The server had a problem');
    expect(within(machines).getByText('Ada’s MacBook')).toBeTruthy();
    failNext = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await within(machines).findByText('Lin’s build box');
  });
});

describe('your machines', () => {
  const MINE = [
    credential({ id: 'mt_Lq2wE4rT6yU8iO0p', lineageRoot: 'mt_Lq2wE4rT6yU8iO0p', memberId: LIN, machineId: 'lin_77aa00bb', runtimeLabel: 'Lin’s build box' }),
    credential(),
  ];

  it('lists a member only their own machines, each opening its page with its settings and removal, and asks no admin route', async () => {
    const update = { leaf: 'update.automatic', effective: false, nextEffective: true, application: 'pending' };
    const asked = deployment(me(LIN, LIN, 'member'), MINE, { '/api/machines/lin_77aa00bb/settings': () => Response.json({ leaves: [update] }) });
    mount(PEOPLE);
    const machines = await machinesGroup();
    await waitFor(() => expect(machines.textContent).toContain('Lin’s build box'));
    expect(machines.textContent).not.toContain('Ada’s MacBook');
    expect(screen.queryByRole('button', { name: INVITE_CONTROLS.button })).toBeNull();
    expect(screen.getByText(/an admin creates a one-time link here/)).toBeTruthy();
    expect(within(machines).getByRole('link', { name: 'Manage' }).getAttribute('href')).toBe(machinePage('lin_77aa00bb'));
    cleanup();
    mount(machinePage('lin_77aa00bb'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Lin’s build box' })).toBeTruthy();
    expect(await screen.findByText('Automatic updates: Off · last reported by this machine')).toBeTruthy();
    expect(screen.getByText(/Waiting for this machine: automatic updates → On/).textContent).toContain('An idle or offline machine waits until activity resumes.');
    expect(screen.getByRole('button', { name: MACHINE_SETTINGS_CONTROLS.action })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop capturing…' })).toBeTruthy();
    expect(screen.getByText('No', { selector: 'span' })).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(adminRequests(asked)).toEqual([]);
    expect(rawIdsIn(document.body)).toEqual([]);
  });

  it('lists every machine to an admin with whose it is, and adds another for the owner themselves, picked first, or from another admin for members alone', async () => {
    deployment({ ...me(ADA, 'Ada', 'admin'), owner: true }, MINE);
    mount(PEOPLE);
    const machines = await machinesGroup();
    await waitFor(() => expect(machines.textContent).toContain('Ada’s MacBook'));
    expect(machines.textContent).toContain('Lin’s build box');
    fireEvent.click(screen.getByRole('button', { name: INVITE_CONTROLS.button }));
    const dialog = await screen.findByRole('dialog', { name: INVITE_CONTROLS.button });
    expect(within(dialog).getByRole('combobox', { name: new RegExp(`^${INVITE_CONTROLS.field}(?::|$)`) }).textContent).toContain('Ada');
    cleanup();
    deployment(me(ADA, 'Ada', 'admin'), MINE);
    mount(PEOPLE);
    fireEvent.click(await screen.findByRole('button', { name: INVITE_CONTROLS.button }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('combobox', { name: new RegExp(`^${INVITE_CONTROLS.field}(?::|$)`) }));
    expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual(['A teammate']);
  });

  it('says a machine that reported an older release than the server’s is behind it, in the list and on its page, and never one that reported none', async () => {
    const machines = machineRows(MINE).map((row) => ({ ...row, release: row.machineId === 'ada_5a2d54af' ? '2.0.0-alpha.9' : null }));
    deployment(me(ADA, 'Ada', 'admin'), MINE, {
      '/api/status': () => Response.json({ release: '2.0.0-alpha.44', schema: { expected: 1, found: 1, matches: true }, target: 'bun', capabilities: [], projects: [] }),
      '/api/machines': () => Response.json({ machines, cursor: null }),
      ...Object.fromEntries(machines.map((machine) => [`/api/machines/${machine.machineId}`, () => Response.json({ machine, contactFacts: 'ready' })])),
    });
    mount(PEOPLE);
    const listed = await machinesGroup();
    await waitFor(() => expect(listed.textContent).toContain('runs 2.0.0-alpha.9, older than this server’s 2.0.0-alpha.44'));
    expect(listed.textContent!.match(/older than/g)).toHaveLength(1);
    cleanup();
    mount(machinePage('ada_5a2d54af'));
    expect(await screen.findByText('Older than this server, which runs 2.0.0-alpha.44. Run myco update on it.')).toBeTruthy();
    cleanup();
    mount(machinePage('lin_77aa00bb'));
    expect(await screen.findByText('Its release is unknown')).toBeTruthy();
  });

  it('says so when none of the member\'s machines can write', async () => {
    deployment(me(LIN, LIN, 'member'), []);
    mount(PEOPLE);
    expect(await screen.findByText('None of your machines can write here now.')).toBeTruthy();
  });

  it('answers a machine the viewer may not see as no machine here', async () => {
    deployment(me(LIN, LIN, 'member'), MINE);
    mount(machinePage('ada_5a2d54af'));
    expect(await screen.findByRole('heading', { level: 1, name: 'No machine here' })).toBeTruthy();
  });
});

describe('Renaming a machine', () => {
  const LINS = credential({ id: 'mt_Lq2wE4rT6yU8iO0p', lineageRoot: 'mt_Lq2wE4rT6yU8iO0p', memberId: LIN, machineId: 'lin_77aa00bb', runtimeLabel: 'Lin’s build box' });

  /** A Deployment whose rename route answers `answer`, renaming the machine on the reads that follow when it is 200. */
  function renaming(viewer: ReturnType<typeof me>, answer: (body: unknown) => Response) {
    let rows = [credential(), LINS];
    const sent: unknown[] = [];
    const asked = deployment(viewer, [], {
      '/api/machines': () => Response.json({ machines: machineRows(rows.filter((c) => viewer.member.role === 'admin' || c.memberId === viewer.member.id)), cursor: null }),
      '/api/machines/lin_77aa00bb': (init) => {
        if (init?.method !== 'PATCH') return Response.json({ machine: machineRows(rows).find((row) => row.machineId === 'lin_77aa00bb'), contactFacts: 'ready' });
        const body = JSON.parse(String(init?.body));
        sent.push({ method: init?.method, body });
        const response = answer(body);
        if (response.status === 200) rows = rows.map((c) => (c.machineId === 'lin_77aa00bb' ? { ...c, runtimeLabel: body.label } : c));
        return response;
      },
    });
    return { asked, sent };
  }

  async function openRename(owner: string) {
    mount(machinePage('lin_77aa00bb'));
    fireEvent.keyDown(await screen.findByRole('button', { name: `More for ${owner}` }), { key: 'Enter' });
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Rename' }));
    return screen.findByRole('dialog', { name: `Rename ${owner}` });
  }

  it('renames another member\'s machine for an admin, then reads the machines and their capture again', async () => {
    const { asked, sent } = renaming(me(ADA, 'Ada', 'admin'), (body) => Response.json({ machineId: 'lin_77aa00bb', name: (body as { label: string }).label }));
    const dialog = await openRename('Lin’s build box');
    const field = within(dialog).getByRole('textbox', { name: 'Machine name' }) as HTMLInputElement;
    expect(field.value).toBe('Lin’s build box');
    expect((within(dialog).getByRole('button', { name: 'Rename machine' }) as HTMLButtonElement).disabled).toBe(true);
    const before = asked.length;
    fireEvent.change(field, { target: { value: '  build-02  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename machine' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent).toEqual([{ method: 'PATCH', body: { label: 'build-02' } }]);
    expect(await screen.findByRole('heading', { level: 1, name: 'build-02' })).toBeTruthy();
    expect(asked.slice(before)).toEqual(expect.arrayContaining(['GET /api/machines/lin_77aa00bb', 'GET /api/status']));
    // The shell asks once what waits on the viewer's own machines; another's page asks nothing more.
    expect(asked.filter((line) => line === 'GET /api/uncaptured')).toHaveLength(1);
  });

  it('says what is wrong with a name before sending it, and sends nothing', async () => {
    const { sent } = renaming(me(ADA, 'Ada', 'admin'), () => Response.json({}));
    const dialog = await openRename('Lin’s build box');
    const field = within(dialog).getByRole('textbox', { name: 'Machine name' });
    const save = within(dialog).getByRole('button', { name: 'Rename machine' }) as HTMLButtonElement;
    for (const [value, words] of [
      ['   ', 'Give the machine a name.'],
      ['x'.repeat(NAME_MAX + 1), `A name is at most ${NAME_MAX} characters; this one is ${NAME_MAX + 1}.`],
      ['bell\u0007box', 'A name can’t hold control or invisible characters.'],
      ['zero\u200bwidth', 'A name can’t hold control or invisible characters.'],
      ['a\u0301\u0301\u0301\u0301\u0301', 'A name can’t stack more than four accents on one letter.'],
    ] as const) {
      fireEvent.change(field, { target: { value } });
      expect(within(dialog).getByRole('alert').textContent).toBe(words);
      expect(save.disabled).toBe(true);
      fireEvent.submit(field.closest('form')!);
    }
    // Sixty-four characters, one of them outside the BMP and counted once, is a name.
    fireEvent.change(field, { target: { value: `${'x'.repeat(NAME_MAX - 1)}🖥` } });
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(save.disabled).toBe(false);
    expect(sent).toEqual([]);
  });

  it('says the server\'s refusal in words, and keeps the dialog open to try again', async () => {
    for (const [answer, words] of [
      [Response.json({ error: 'bad_request', reason: 'label must be 1 to 64 printable characters' }, { status: 400 }), 'The server didn’t take that name. A name is 1 to 64 characters, every one of them printable.'],
      [Response.json({ error: 'not_found' }, { status: 404 }), 'This machine is no longer here, or it isn’t yours to rename.'],
      [Response.json({ error: 'internal' }, { status: 503 }), 'The server had a problem, and the change may not have been saved. Check before you try again.'],
    ] as const) {
      renaming(me(ADA, 'Ada', 'admin'), () => answer.clone());
      const dialog = await openRename('Lin’s build box');
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Machine name' }), { target: { value: 'build-02' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Rename machine' }));
      expect((await within(dialog).findByRole('alert')).textContent).toBe(words);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      fireEvent.keyDown(await screen.findByRole('button', { name: 'More for Lin’s build box' }), { key: 'Enter' });
      fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Rename' }));
      expect(within(await screen.findByRole('dialog', { name: 'Rename Lin’s build box' })).queryByRole('alert')).toBeNull();
      cleanup();
    }
  });

  it('names an unnamed machine from empty', async () => {
    const unnamed = credential({ id: 'mt_Uu7yT6rE5wQ4aS3d', lineageRoot: 'mt_Uu7yT6rE5wQ4aS3d', memberId: LIN, machineId: 'lin_99cc11dd', runtimeLabel: null });
    deployment(me(LIN, LIN, 'member'), [LINS, unnamed]);
    mount(machinePage('lin_99cc11dd'));
    fireEvent.keyDown(await screen.findByRole('button', { name: 'More for A machine' }), { key: 'Enter' });
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Rename' }));
    const dialog = await screen.findByRole('dialog', { name: 'Name this machine' });
    expect((within(dialog).getByRole('textbox', { name: 'Machine name' }) as HTMLInputElement).value).toBe('');
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });

  it('decides who may rename: an admin any machine, a member their own, nobody a machine with no id', () => {
    expect(canRename({ machineId: 'm1', memberId: LIN }, ADA, true)).toBe(true);
    expect(canRename({ machineId: 'm1', memberId: LIN }, LIN, false)).toBe(true);
    expect(canRename({ machineId: 'm1', memberId: ADA }, LIN, false)).toBe(false);
    expect(canRename({ machineId: 'm1', memberId: LIN }, null, false)).toBe(false);
    expect(canRename({ machineId: null, memberId: LIN }, ADA, true)).toBe(false);
  });

  it('takes exactly the names the server takes', () => {
    expect(NAME_MAX).toBe(SERVER_NAME_MAX);
    const names = [
      '', ' ', 'a', '  padded  ', 'x'.repeat(64), 'x'.repeat(65), `${'x'.repeat(63)}🖥`, `${'x'.repeat(64)}🖥`, ` ${'x'.repeat(64)} `,
      'tab\there', 'new\nline', 'bell\u0007', 'del\u007f', 'zero\u200bwidth', 'bidi\u202eflip', 'bom\ufeff', 'line\u2028sep', 'para\u2029sep',
      'private\ue000use', 'unassigned\u0378', 'lone\ud800surrogate', 'soft\u00adhyphen',
      'é', 'e\u0301', 'a\u0301\u0301\u0301\u0301', 'a\u0301\u0301\u0301\u0301\u0301', 'नमस्ते', '日本語のマシン', 'Ada’s MacBook', 'build-02.local', '🖥️ desk',
    ];
    expect(names.map((name) => [name, nameProblem(name) === null])).toEqual(names.map((name) => [name, displayName(name) !== null]));
  });
});
