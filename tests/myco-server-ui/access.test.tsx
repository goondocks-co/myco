import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
/**
 * Deployment access on Settings › People and machines and each machine's page: members, invitations, machines and
 * Myco's run credentials, as an admin administers them. Every destructive act
 * sits in a ⋯ menu behind a confirm that keeps the server's refusal in view.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, describe, expect, it } from 'bun:test';
import { dateTimeWords } from '@goondocks/myco-shared/time-words';
import { MACHINE_SETTINGS_CONTROLS } from '@goondocks/myco-shared/setup-guidance';
import { INVITE_CONTROLS, MEMBER_KEEPS_MACHINES, rejoinHint } from '@goondocks/myco-shared/member-protocol';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import type { CredentialRow } from '../../packages/myco-server/ui/src/features/admin/wire';
import { machineRows } from './machine-fixtures';

// jsdom lays nothing out, so it has no scrollIntoView; Radix's select calls it as it opens.
(window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

const ADA = 'mem_q3Vb8xRk2LmT7wYz';
const LIN = 'mem_Hn5-pC0dJfA9sE_u';
const ME = { sub: '583231', login: 'octocat', member: { id: ADA, label: 'Ada', role: 'admin' as const } };
const MEMBERS = { members: [
  { id: ADA, label: 'Ada', role: 'admin', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 2, liveMachines: 2 },
  { id: LIN, label: 'Lin', role: 'member', linked: false, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 0, liveMachines: 0 },
] };
const NOW_MS = Date.now();
const project = (projectId: string, name: string, archivedAt: number | null = null) => ({ projectId, name, createdAt: 0, archivedAt });

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

/** One stubbed endpoint, handed the request and its URL so it can answer what the page asked for. */
type Endpoint = (init?: RequestInit, url?: URL) => Response | Promise<Response>;

function server(routes: Record<string, Endpoint>): { posts: { path: string; body: unknown }[] } {
  const posts: { path: string; body: unknown }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    if (init?.method === 'POST') posts.push({ path: url.pathname, body: init.body ? JSON.parse(String(init.body)) : undefined });
    return routes[url.pathname]?.(init, url) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return { posts };
}

function mount(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
}

const credential = (over: Record<string, unknown> = {}) => ({
  id: 'mt_Xr4pQ9sLw2Ze8KbN', memberId: ADA, machineId: 'ada_5a2d54af', runtimeLabel: 'Ada’s MacBook', expiresAt: NOW_MS + 86_400_000, revokedAt: null, revokedBy: null,
  bytesWritten: 0, lineageRoot: 'mt_Xr4pQ9sLw2Ze8KbN', lineageStartedAt: NOW_MS - 86_400_000, firstUsedAt: null, live: true, purpose: 'person', ...over,
});
const FLEET_WORKER = {
  credentialId: 'mt_Xr4pQ9sLw2Ze8KbN', machineId: 'ada_5a2d54af', offers: [{ id: 'codex', authenticated: true }], capabilities: [],
  lastReason: 'no_work', lastSeenAt: NOW_MS - 3_000, busy: null, eligible: true, recent: true,
};
const status = (workers: Record<string, unknown> = {}) => ({
  schema: { expected: 44, found: 44, matches: true }, target: 'bun', capabilities: [], projects: [],
  workers: { available: true, workersBusy: 0, runsQueued: 0, recentWithinMs: 90_000, fleet: [FLEET_WORKER], ...workers },
});

/** A Deployment whose credentials answer per purpose, as the route does. */
function accessServer(credentials: { member?: unknown[]; run?: unknown[] }, routes: Record<string, Endpoint> = {}) {
  const members = credentials.member ?? [];
  const machines = machineRows(members as CredentialRow[]);
  return server({
    '/auth/me': () => Response.json(dashboardMe(ME)),
    '/api/projects': () => Response.json({ projects: [] }),
    '/api/members': () => Response.json(MEMBERS),
    '/api/enrollment': () => Response.json({ invitations: [] }),
    '/api/status': () => Response.json(status()),
    '/api/credentials': (_init, url) => Response.json({
      rows: url?.searchParams.get('purpose') === 'run' ? credentials.run ?? [] : credentials.member ?? [],
      cursor: null,
    }),
    '/api/machines': () => Response.json({ machines, cursor: null }),
    ...Object.fromEntries(machines.map((row) => [`/api/machines/${row.machineId}`, () => Response.json({ machine: row, contactFacts: 'ready' })])),
    '/api/runners': () => Response.json({ observedAt: NOW_MS, runners: [], queue: { observedAt: NOW_MS, count: 0, oldestAt: null, reasons: [], nativeNeedsRunner: false }, cursor: null }),
    '/api/runners/removed': () => Response.json({ runners: [], cursor: null }),
    '/api/uncaptured': () => Response.json({ items: [], groups: [], remoteless: [], waiting: { repositories: 0, losing: 0 }, cursor: null }),
    ...routes,
  });
}

/** A runner on Ada’s machine. */
const miniRunner = (over: Record<string, unknown> = {}) => ({ id: 'rn_mini', name: 'mini', machineId: 'ada_5a2d54af', state: 'enabled', display: 'Online', connected: true, busy: null, revision: 1, createdAt: NOW_MS, createdBy: ADA, removedAt: null,
  lastSeenAt: NOW_MS, offersObservedAt: NOW_MS, offers: [], os: null, arch: null, version: null, channel: null, latestVersion: null, lastCheckAt: null, lastResult: null, blockedVersion: null, updateState: null, updateRequest: null,
  readiness: { state: 'ready', reason: '', observedAt: NOW_MS }, capabilities: [], labels: [], preference: null, models: [], lastReason: null, lastAttempted: null, lastCompleted: null, lastFailed: null, ...over });

const PEOPLE = '/settings/people';
const ADA_MACHINE = '/settings/people/machines/ada_5a2d54af';

/** Opens a ⋯ menu by its trigger and answers the menu. */
async function menuOf(trigger: HTMLElement): Promise<HTMLElement> {
  fireEvent.keyDown(trigger, { key: 'Enter' });
  return screen.findByRole('menu');
}

/** Opens a person's Manage menu and answers the menu. */
async function personMenu(name: string): Promise<HTMLElement> {
  const list = await screen.findByRole('list', { name: 'Members' });
  const row = within(list).getAllByRole('listitem').find((item) => item.querySelector('.font-medium')?.firstChild?.textContent === name)!;
  return menuOf(within(row).getByRole('button', { name: 'Manage' }));
}

/** Opens the machine page's confirmation to stop it capturing. */
async function openRemove(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: 'Stop capturing…' }));
  return screen.findByRole('dialog', { name: 'Stop Ada’s MacBook capturing?' });
}

describe('invitations', () => {
  it('invites a teammate to the projects picked and shows the exact `myco login` command once', async () => {
    const made = Promise.withResolvers<Response>();
    const { posts } = accessServer({}, {
      '/api/projects': () => Response.json({ projects: [project('proj_a', 'Apollo'), project('proj_b', 'Borealis'), project('proj_old', 'Cassini', NOW_MS)] }),
      '/api/enrollment': (init) => init?.method === 'POST' ? made.promise : Response.json({ invitations: [] }),
    });
    mount(PEOPLE);
    fireEvent.click(await screen.findByRole('button', { name: INVITE_CONTROLS.invite }));
    let dialog = await screen.findByRole('dialog', { name: INVITE_CONTROLS.invite });
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: ' Lin Ortega ' } });
    const apollo = await within(dialog).findByRole('checkbox', { name: 'Apollo' });
    expect(within(dialog).queryByRole('checkbox', { name: 'Cassini' })).toBeNull();
    // With none picked, the dialog says what that means.
    expect(within(dialog).getByRole('status').textContent).toMatch(/see none/);
    fireEvent.click(apollo);
    expect(within(dialog).queryByRole('status')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create invitation link' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    made.resolve(Response.json({ key: MYCO_TOKENS.invitation.format('k'.repeat(43)), id: 'en_1', expiresAt: NOW_MS + 60_000, role: 'member', projectId: null }, { status: 201 }));
    dialog = await screen.findByRole('dialog', { name: 'Invitation ready' });
    // What the admin sends, then what the teammate runs with it.
    expect([...dialog.querySelectorAll('code')].map((code) => code.textContent)).toEqual([`${window.location.origin}/join#${MYCO_TOKENS.invitation.format('k'.repeat(43))}`, `myco login ${window.location.origin}/join#${MYCO_TOKENS.invitation.format('k'.repeat(43))}`]);
    expect(dialog.textContent).toMatch(/shown only now/);
    expect(posts).toEqual([{ path: '/api/enrollment', body: { ttlMinutes: 60, name: 'Lin Ortega', projects: ['proj_a'] } }]);
    expect(dialog.querySelector('[data-invite-projects]')!.textContent).toContain('Apollo');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: INVITE_CONTROLS.invite }));
    dialog = await screen.findByRole('dialog', { name: INVITE_CONTROLS.invite });
    expect(within(dialog).getByRole('button', { name: 'Create invitation link' })).toBeTruthy();
    expect(dialog.querySelector('code')).toBeNull();
    expect(posts).toHaveLength(1);
  });

  it('adds a machine for a member picked in the For field, in the words the member\'s rejoin notice quotes', async () => {
    const { posts } = accessServer({}, {
      '/auth/me': () => Response.json(dashboardMe({ ...ME, owner: true })),
      '/api/enrollment': (init) => init?.method === 'POST' ? Response.json({ key: MYCO_TOKENS.invitation.format('m'.repeat(43)), id: 'en_2', expiresAt: NOW_MS + 86_400_000, role: 'member', projectId: null }, { status: 201 }) : Response.json({ invitations: [] }),
    });
    mount(PEOPLE);
    fireEvent.click(await screen.findByRole('button', { name: INVITE_CONTROLS.button }));
    let dialog = await screen.findByRole('dialog', { name: INVITE_CONTROLS.button });
    // The owner is picked first; their field lists every live person.
    const field = within(dialog).getByRole('combobox', { name: new RegExp(`^${INVITE_CONTROLS.field}(?::|$)`) });
    expect(field.textContent).toContain('Ada');
    fireEvent.click(field);
    fireEvent.click(await screen.findByRole('option', { name: 'Lin' }));
    fireEvent.click(within(dialog).getByRole('combobox', { name: /^How\ long\ the\ link\ works(?::|$)/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'For a day' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create link' }));
    await waitFor(() => expect(screen.getByRole('dialog').querySelector('code')?.textContent).toBe(`myco login ${window.location.origin}/join#${MYCO_TOKENS.invitation.format('m'.repeat(43))}`));
    dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('On the machine to add, run:');
    expect(posts).toEqual([{ path: '/api/enrollment', body: { memberId: LIN, ttlMinutes: 1440 } }]);
    expect(rejoinHint()).toContain(`${INVITE_CONTROLS.page} → ${INVITE_CONTROLS.button} → ${INVITE_CONTROLS.field}`);
  });

  it('removes a person and withdraws an invitation only once each is confirmed', async () => {
    const { posts } = accessServer({}, {
      '/api/enrollment': () => Response.json({ invitations: [{ id: 'en_1', memberId: null, createdBy: ADA, createdAt: NOW_MS, expiresAt: NOW_MS + 3_600_000, role: 'member', projectId: null, projects: [{ projectId: 'proj_a', name: 'Apollo' }] }] }),
      '/api/enrollment/en_1/revoke': () => Response.json({ revoked: true }),
      [`/api/members/${LIN}/revoke`]: () => Response.json({ revoked: true }),
    });
    mount(PEOPLE);
    expect((await screen.findByRole('list', { name: 'Invitations' })).textContent).toContain('Apollo');
    fireEvent.click(within(await menuOf(await screen.findByRole('button', { name: 'More for this invitation' }))).getByRole('menuitem', { name: 'Withdraw' }));
    let dialog = await screen.findByRole('dialog', { name: 'Withdraw this invitation?' });
    expect(posts).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Withdraw invitation' }));
    await waitFor(() => expect(posts.map((post) => post.path)).toEqual(['/api/enrollment/en_1/revoke']));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(within(await personMenu('Lin')).getByRole('menuitem', { name: 'Remove' }));
    dialog = await screen.findByRole('dialog', { name: 'Remove Lin?' });
    expect(dialog.textContent).toContain(MEMBER_KEEPS_MACHINES);
    expect(posts).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: /^Remove/ }));
    await waitFor(() => expect(posts.map((post) => post.path)).toEqual(['/api/enrollment/en_1/revoke', `/api/members/${LIN}/revoke`]));
  });

  it('sends and names only the projects still offered once one that was picked is archived', async () => {
    let gone = false;
    const { posts } = accessServer({}, {
      '/api/projects': () => Response.json({ projects: [project('proj_a', 'Apollo', gone ? NOW_MS : null), project('proj_b', 'Borealis')] }),
      '/api/enrollment': (init) => {
        if (init?.method !== 'POST') return Response.json({ invitations: [] });
        if (!gone) { gone = true; return Response.json({ error: 'project_archived' }, { status: 409 }); }
        return Response.json({ key: MYCO_TOKENS.invitation.format('k'.repeat(43)), id: 'en_1', expiresAt: NOW_MS + 3_600_000 }, { status: 201 });
      },
    });
    mount(PEOPLE);
    fireEvent.click(await screen.findByRole('button', { name: 'Invite a teammate' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'Apollo' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create invitation link' }));
    await within(dialog).findByRole('alert');
    await waitFor(() => expect(within(dialog).queryByRole('checkbox', { name: 'Apollo' })).toBeNull());
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Borealis' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create invitation link' }));
    await waitFor(() => expect(document.querySelector('[data-invite-projects]')!.textContent).toContain('Borealis'));
    expect(posts.at(-1)).toMatchObject({ body: { projects: ['proj_b'] } });
  });

  it('shows an administrator under Manage when a person accepted what joining shares', async () => {
    accessServer({}, { '/api/members': () => Response.json({ members: MEMBERS.members.map((member) => ({ ...member, acceptedAt: member.id === LIN ? NOW_MS : null })) }) });
    mount(PEOPLE);
    expect((await personMenu('Lin')).textContent).toContain(dateTimeWords(NOW_MS));
  });

  it('shows the one-time link that connects a person’s GitHub account once, and never to whoever is picked next', async () => {
    accessServer({}, { [`/api/members/${LIN}/link-github`]: () => Response.json({ key: MYCO_TOKENS.link.format('k'.repeat(43)), expiresAt: NOW_MS + 3_600_000 }, { status: 201 }) });
    mount(PEOPLE);
    fireEvent.click(within(await personMenu('Lin')).getByRole('menuitem', { name: 'Connect GitHub' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Connect a GitHub account to Lin' })).getByRole('button', { name: 'Create link' }));
    const ready = await screen.findByRole('dialog', { name: 'Link ready' });
    expect(ready.querySelector('code')?.textContent).toBe(`${window.location.origin}/link#${MYCO_TOKENS.link.format('k'.repeat(43))}`);
    fireEvent.keyDown(ready, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(within(await personMenu('Lin')).getByRole('menuitem', { name: 'Connect GitHub' }));
    expect((await screen.findByRole('dialog', { name: 'Connect a GitHub account to Lin' })).querySelector('code')).toBeNull();
  });
});

describe('machines', () => {
  it('offers the folders a machine captures on its own, and saves only what changed', async () => {
    const puts: { path: string; body: unknown }[] = [];
    let roots: string[] = ['~/Repos'];
    accessServer({ member: [credential({ id: 'mt_1aaaaaaaaaaaa', lineageRoot: 'mt_1aaaaaaaaaaaa' })] }, {
      '/api/machines/ada_5a2d54af/settings': () => Response.json({ machineId: 'ada_5a2d54af', leaves: [
        { leaf: 'capture.plan_dirs', configured: false, value: [], updatedAt: null, updatedBy: null },
        { leaf: 'capture.auto_join_roots', configured: true, value: roots, updatedAt: null, updatedBy: null },
        { leaf: 'capture.connect_roots', configured: false, value: {}, updatedAt: null, updatedBy: null },
      ] }),
      '/api/machines/ada_5a2d54af/settings/capture.auto_join_roots': (init) => {
        const body = JSON.parse(String(init?.body)) as { value: string[] };
        puts.push({ path: '/api/machines/ada_5a2d54af/settings/capture.auto_join_roots', body });
        roots = body.value;
        return Response.json({ applied: true });
      },
    });
    mount(ADA_MACHINE);
    fireEvent.click(await screen.findByRole('button', { name: MACHINE_SETTINGS_CONTROLS.action }));
    const dialog = await screen.findByRole('dialog', { name: 'Settings for Ada’s MacBook' });
    const captured = await within(dialog).findByRole('region', { name: 'Folders it captures' });
    expect(within(captured).getByRole('list', { name: 'Folders it captures' }).textContent).toBe('~/Repos');
    // Server-written connections have no folder editor.
    expect(dialog.querySelector('[data-machine-leaf="capture.connect_roots"]')).toBeNull();
    // A folder that does not start at the home or the root is refused before it is ever sent, and so is the whole home.
    for (const [folder, why] of [['Repos', 'starts with ~/, / or a drive'], ['~', 'not the home itself'], ['C:\\', 'not the drive itself']] as const) {
      fireEvent.change(within(captured).getByLabelText('Folder to capture'), { target: { value: folder } });
      fireEvent.click(within(captured).getByRole('button', { name: 'Add' }));
      expect((await within(captured).findByRole('alert')).textContent).toContain(why);
    }
    fireEvent.change(within(captured).getByLabelText('Folder to capture'), { target: { value: '~/work' } });
    fireEvent.click(within(captured).getByRole('button', { name: 'Add' }));
    fireEvent.click(within(captured).getByRole('button', { name: 'Remove ~/Repos' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save folders' }));
    await waitFor(() => expect(puts).toEqual([{ path: '/api/machines/ada_5a2d54af/settings/capture.auto_join_roots', body: { value: ['~/work'] } }]));
    fireEvent.click(within(captured).getByRole('button', { name: 'Remove ~/work' }));
    expect(within(captured).getByText('None: every repository waits in Needs you until it’s connected.')).toBeTruthy();
  });

  it('keeps a list\'s unsaved folders when its save is refused, says so on that list, and saves the other', async () => {
    let plans: string[] = [];
    const puts: string[] = [];
    accessServer({ member: [credential({ id: 'mt_1aaaaaaaaaaaa', lineageRoot: 'mt_1aaaaaaaaaaaa' })] }, {
      '/api/machines/ada_5a2d54af/settings': () => Response.json({ machineId: 'ada_5a2d54af', leaves: [
        { leaf: 'capture.plan_dirs', configured: plans.length > 0, value: plans, updatedAt: null, updatedBy: null },
        { leaf: 'capture.auto_join_roots', configured: true, value: ['~/Repos'], updatedAt: null, updatedBy: null },
      ] }),
      '/api/machines/ada_5a2d54af/settings/capture.auto_join_roots': () => {
        puts.push('capture.auto_join_roots');
        return puts.length > 1 ? Response.json({ error: 'not_found' }, { status: 404 }) : Response.json({ applied: false, reason: 'malformed', leaf: 'capture.auto_join_roots', detail: 'expected at most 16 paths' }, { status: 400 });
      },
      '/api/machines/ada_5a2d54af/settings/capture.plan_dirs': (init) => {
        puts.push('capture.plan_dirs');
        plans = (JSON.parse(String(init?.body)) as { value: string[] }).value;
        return Response.json({ applied: true });
      },
    });
    mount(ADA_MACHINE);
    fireEvent.click(await screen.findByRole('button', { name: MACHINE_SETTINGS_CONTROLS.action }));
    const dialog = await screen.findByRole('dialog', { name: 'Settings for Ada’s MacBook' });
    const captured = await within(dialog).findByRole('region', { name: 'Folders it captures' });
    const planned = within(dialog).getByRole('region', { name: 'Extra plan folders' });
    expect(screen.getByText(/^This machine hasn’t reported its folders yet\./)).toBeTruthy();
    fireEvent.change(within(captured).getByLabelText('Folder to capture'), { target: { value: `~/${'a'.repeat(300)}` } });
    fireEvent.click(within(captured).getByRole('button', { name: 'Add' }));
    expect(within(captured).getByRole('alert').textContent).toBe('That folder can’t be used: its path is 302 characters long, and a path here has at most 256.');
    fireEvent.change(within(captured).getByLabelText('Folder to capture'), { target: { value: '~/work' } });
    fireEvent.click(within(captured).getByRole('button', { name: 'Add' }));
    fireEvent.change(within(planned).getByLabelText('Plan folder to add'), { target: { value: '~/notes/plans' } });
    fireEvent.click(within(planned).getByRole('button', { name: 'Add' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save folders' }));
    await waitFor(() => expect(puts).toEqual(['capture.auto_join_roots', 'capture.plan_dirs']));
    expect((await within(captured).findByRole('alert')).textContent).toBe('Not saved: The server could not accept those folders: expected at most 16 paths.');
    await waitFor(() => expect(within(planned).getByRole('list', { name: 'Extra plan folders' }).textContent).toBe('~/notes/plans'));
    expect(within(planned).queryByRole('alert')).toBeNull();
    // The refused list keeps what the viewer typed, ready to change and save again.
    expect(within(captured).getByRole('list', { name: 'Folders it captures' }).textContent).toBe('~/Repos~/work');
    expect((within(dialog).getByRole('button', { name: 'Save folders' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save folders' }));
    await waitFor(() => expect(within(captured).getByRole('alert').textContent).toBe('Not saved: This is no longer here, or it isn’t yours to change.'));
  });

  it('keeps a zero-revocation Stop outcome visible as an unsuccessful action', async () => {
    accessServer({ member: [credential()] }, { '/api/machines/ada_5a2d54af/stop': () => Response.json({ revoked: 0, revokedBy: ADA }) });
    mount(ADA_MACHINE);
    const dialog = await openRemove();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop capturing' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('No sign-in was stopped');
    expect(screen.getByRole('dialog', { name: 'Stop Ada’s MacBook capturing?' })).toBeTruthy();
  });

  it('retries one machine-scoped stop after a refusal', async () => {
    const ids = ['mt_StopOne1aaaaaaaa', 'mt_StopTwo2bbbbbbbb', 'mt_StopThree3cccccc'];
    const asked: string[] = [];
    let fails = true;
    const stop = () => {
      asked.push('machine');
      return fails ? new Response(null, { status: 503 }) : Response.json({ revoked: 3, revokedBy: ADA });
    };
    accessServer(
      { member: ids.map((id, i) => credential({ id, lineageRoot: id, lineageStartedAt: NOW_MS - (i + 1) * 60_000 })) },
      { '/api/machines/ada_5a2d54af/stop': stop },
    );
    mount(ADA_MACHINE);
    const dialog = await openRemove();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop capturing' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('The server had a problem, and the change may not have been saved. Check before you try again.');
    expect(asked).toEqual(['machine']);
    fails = false;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop capturing' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Stop Ada’s MacBook capturing?' })).toBeNull());
    expect(asked).toEqual(['machine', 'machine']);
  });
});

describe('a machine that captures and runs Myco’s work', () => {
  it('lets a non-owner admin stop its capture and remove its runner as two actions, each saying what carries on', async () => {
    const { posts } = accessServer({ member: [credential()] }, {
      '/api/runners': () => Response.json({ observedAt: NOW_MS, runners: [miniRunner()], queue: { observedAt: NOW_MS, count: 0, oldestAt: null, reasons: [], nativeNeedsRunner: false }, cursor: null }),
      '/api/machines/ada_5a2d54af/stop': () => Response.json({ revoked: 1, revokedBy: ADA }),
      '/api/runners/rn_mini/remove': () => Response.json({ changed: true }),
    });
    mount(ADA_MACHINE);
    const stop = await openRemove();
    expect(stop.textContent).toContain('mini stays registered as a runner; removing it is a separate action.');
    fireEvent.click(within(stop).getByRole('button', { name: 'Stop capturing' }));
    await waitFor(() => expect(posts.map((post) => post.path)).toEqual(['/api/machines/ada_5a2d54af/stop']));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove mini…' }));
    const remove = await screen.findByRole('dialog', { name: 'Remove mini as a runner?' });
    expect(remove.textContent).toContain('Capture on this machine continues');
    fireEvent.click(within(remove).getByRole('button', { name: 'Remove mini' }));
    await waitFor(() => expect(posts.map((post) => post.path)).toEqual(['/api/machines/ada_5a2d54af/stop', '/api/runners/rn_mini/remove']));
  });
});
