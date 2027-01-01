/**
 * A project's settings: what Myco does there, the repository its code tasks
 * read, the access keys agents outside this server read it with, and release
 * tracking. Every change that ends something is confirmed from a menu, a key
 * is shown once, and a refusal stays in view.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { TASK_DESCRIPTIONS } from './task-fixture';

const ADA = 'mem_q3Vb8xRk2LmT7wYz';
const LIN = 'mem_Hn5-pC0dJfA9sE_u';
const P = 'proj_6d79636f3a3e1c0b8a2f4e7d9c150a11';
const ADMIN = { sub: '1', login: 'ada', member: { id: ADA, label: 'Ada', role: 'admin' as const } };
const NOW = Date.now();
const HOUR = 3_600_000;
const PROJECTS = { projects: [{ projectId: P, name: 'Myco', createdAt: 0, sessionCount: 3, lastActivityAt: NOW, archivedAt: null, archivedBy: null }] };
const MEMBERS = { members: [
  { id: ADA, label: 'Ada', role: 'admin', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 1 },
  { id: LIN, label: LIN, role: 'member', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 1 },
] };
const grant = (over: Record<string, unknown> = {}) => ({
  id: 'eg_live1', projectId: P, label: 'review bot', createdBy: ADA, createdAt: NOW - 3 * 24 * HOUR, expiresAt: null,
  lastUsedAt: NOW - 2 * HOUR, revokedAt: null, revokedBy: null, rotatedTo: null, ...over,
});
const REPOSITORY = {
  revision: 'rev_7', url: 'https://github.com/goondocks-co/myco', branch: 'main', repositoryId: 1296269, installationId: 41, updatedAt: NOW - HOUR, updatedBy: ADA,
};
const RELEASES = {
  enabled: false, productionRefs: [], integrationRefs: [], packageMap: [], includeUnknown: false, maxLookups: 50,
  revision: null, updatedAt: null, updatedBy: null, repository: { url: REPOSITORY.url, branch: 'main' }, check: null, problem: null, building: false, unresolvedStates: 0,
};
/** The server's App installed by the organization that owns it, used with no approval, and by a look-alike account never approved. */
const INSTALLATIONS = {
  installations: [
    { installationId: 41, account: { id: 9001, login: 'goondocks-co', type: 'Organization' }, approved: true, owner: true, suspended: false },
    { installationId: 666, account: { id: 6660, login: 'go0ndocks-co', type: 'Organization' }, approved: false, owner: false, suspended: false },
  ],
  accounts: [],
  page: 1, more: true, app: { slug: 'myco-app', name: 'Myco (app)', owner: { id: 9001, login: 'goondocks-co', type: 'Organization' } },
};
const CHOICES = { repositories: [{ id: 1296269, fullName: 'goondocks-co/myco', defaultBranch: 'main', private: true }], more: false };

interface Sent { method: string; path: string; body: unknown }
const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

function server(routes: Record<string, (init?: RequestInit) => Response | Promise<Response>>): { sent: Sent[]; asked: string[] } {
  const sent: Sent[] = [];
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const pathname = new URL(href, 'https://s').pathname;
    const method = init?.method ?? 'GET';
    asked.push(`${method} ${pathname}`);
    if (method !== 'GET') sent.push({ method, path: pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return routes[`${method} ${pathname}`]?.(init) ?? routes[pathname]?.(init) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return { sent, asked };
}

const api = `/api/projects/${P}`;
const base = (extra: Record<string, (init?: RequestInit) => Response | Promise<Response>> = {}) => ({
  '/auth/me': () => Response.json(dashboardMe(ADMIN)),
  '/api/projects': () => Response.json(PROJECTS),
  '/api/members': () => Response.json(MEMBERS),
  '/api/placement': () => Response.json({ phase: 'fresh' }),
  '/api/status': () => Response.json({ target: 'bun' }),
  '/api/tasks': () => Response.json({ tasks: TASK_DESCRIPTIONS }),
  [`${api}/capabilities`]: () => Response.json({ revisions: {}, capabilityRevisions: {}, settings: { 'agent.spore_curation.daily_runs': 5 }, capabilities: { cortex: true, canopy: false, skills: false, vault_evolution: true } }),
  [`${api}/repository`]: () => Response.json({ repository: REPOSITORY, disconnected: null, appConfigured: true }),
  '/api/github-app/installations': () => Response.json(INSTALLATIONS),
  '/api/github-app/installations/41/repositories': () => Response.json(CHOICES),
  [`${api}/grants`]: () => Response.json({ grants: [grant(), grant({ id: 'eg_old', label: 'old bot', revokedAt: NOW - HOUR, revokedBy: ADA, rotatedTo: 'eg_live1' })] }),
  [`${api}/release-provenance`]: () => Response.json({ releaseProvenance: RELEASES }),
  ...extra,
});

function Where() {
  const location = useLocation();
  return <span data-testid="location">{`${location.pathname}${location.search}${location.hash}`}</span>;
}

function mount(path: string) {
  const proto = window.HTMLElement.prototype as unknown as { scrollIntoView?: () => void };
  proto.scrollIntoView ??= () => undefined;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /><Where /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  return client;
}

const sectionOf = (id: string) => document.getElementById(id) as HTMLElement;
async function openMenu(name: string) {
  fireEvent.keyDown(await screen.findByRole('button', { name }), { key: 'Enter' });
  return screen.findByRole('menu');
}

describe('a project\'s settings', () => {
  it('lets an admin preview curation while it is off, reading each outcome and refusal and continuing from where the last answer left off', async () => {
    const first = { version: 2, projectId: P, position: { after_at: 1 }, shown: ['decision-a'] };
    const further = { version: 2, projectId: P, position: { after_at: 2 }, shown: [] };
    const answers: Array<() => Response> = [
      () => Response.json({ outcome: 'group_found', runId: 'run_preview01', projectId: P, queued: true, continuation: first }),
      () => Response.json({ error: 'invalid_curation_continuation', message: 'Invalid curation continuation.' }, { status: 400 }),
      () => Response.json({ outcome: 'no_qualifying_group', continuation: further, message: 'none' }),
      () => Response.json({ outcome: 'vectors_pending', continuation: null, message: 'pending' }),
      () => Response.json({ error: 'daily_limit', task: 'curate-spores', perDay: 5, message: 'spent' }, { status: 429 }),
      () => Response.json({ error: 'curation_preview_held', message: 'Previews are paused while a restore runs.' }, { status: 409 }),
    ];
    const { sent } = server(base({
      [`${api}/capabilities`]: () => Response.json({ revisions: {}, capabilityRevisions: {}, capabilities: { cortex: true, spore_curation: false }, settings: { 'agent.spore_curation.daily_runs': 5 } }),
      'POST /api/harness/dispatch': () => answers.shift()!(),
    }));
    mount(`/p/${P}/settings`);
    const row = (await screen.findByRole('button', { name: 'Preview one group' })).closest<HTMLElement>('[data-setting="curation.preview"]')!;
    expect(row.textContent).toContain('A preview changes nothing');
    const press = async (name: string, shows: string) => {
      fireEvent.click(within(row).getByRole('button', { name }));
      await waitFor(() => expect(row.textContent).toContain(shows));
    };
    await press('Preview one group', 'Preview queued. It starts when a machine is free.');
    expect(within(row).getByRole('link', { name: /Open the preview/ }).getAttribute('href')).toBe(`/p/${P}/work/runs/run_preview01`);
    const sitting = 'The next preview skips a group whose spores were all shown here already. A preview records nothing, so leaving this page starts again from the first group.';
    expect(row.textContent).toContain(sitting);
    await press('Preview the next group', 'The place to look further from is no longer valid. Preview again to start from the beginning.');
    expect(row.textContent).not.toContain(sitting);
    await press('Preview one group', 'No group in this stretch of spores needs curation. Look further to check the next stretch.');
    await press('Look further', 'The spores checked aren’t searchable for similarity yet, so no group could be found.');
    await press('Preview one group', 'Your previews in this Project are used up (5 in 24 hours). You can preview again once an earlier preview is a day old.');
    await press('Preview one group', 'Previews are paused while a restore runs.');
    const body = { projectId: P, task: 'curate-spores', dryRun: true };
    expect(sent.map((request) => request.body)).toEqual([body, { ...body, continuation: first }, body, { ...body, continuation: further }, body, body]);
  });

  it('switches a capability through the project route, and says why when the server refuses', async () => {
    let refuse = false;
    const { sent } = server(base({ [`PUT ${api}/capabilities/canopy`]: () => (refuse ? Response.json({ error: 'nope' }, { status: 503 }) : Response.json({ applied: true })) }));
    mount(`/p/${P}/settings`);
    const map = await screen.findByRole('switch', { name: 'Code map' });
    expect(map.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(map);
    await waitFor(() => expect(sent).toEqual([{ method: 'PUT', path: `${api}/capabilities/canopy`, body: { enabled: true } }]));
    refuse = true;
    fireEvent.click(screen.getByRole('switch', { name: 'Code map' }));
    expect((await within(sectionOf('capabilities')).findByRole('alert')).textContent).toBe('The server had a problem, and the change may not have been saved. Check before you try again.');
  });
});

it('saves release tracking as one write, with every rule and the revision it had when the form opened, whatever is saved meanwhile', async () => {
  const form = { enabled: true, productionRefs: ['refs/tags/myco/v*'], integrationRefs: ['main'], packageMap: [{ pathGlob: 'packages/myco/', tagPattern: 'refs/tags/myco/v*' }], includeUnknown: true, maxLookups: 50, revision: 'rev_1' };
  let now: object = form;
  const { sent } = server(base({ [`${api}/release-provenance`]: () => Response.json({ releaseProvenance: { ...RELEASES, ...now } }) }));
  const client = mount(`/p/${P}/settings`);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit release tracking' }));
  const save = await screen.findByRole('button', { name: 'Save release tracking' });
  now = { ...form, productionRefs: ['refs/tags/newer/v*'], revision: 'rev_2' };
  await act(() => client.invalidateQueries());
  await waitFor(() => expect(document.body.textContent).toContain('newer/v*'));
  fireEvent.click(save);
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]!.body).toEqual(form);
});

describe('the repository', () => {
  it('shows what is connected, offers only approved installations, and approves an account by its installation', async () => {
    let connected = REPOSITORY;
    const { sent } = server(base({
      [`${api}/repository`]: () => Response.json({ repository: connected, disconnected: null, appConfigured: true }),
      [`PUT ${api}/repository`]: () => Response.json({ repository: REPOSITORY, disconnected: null, appConfigured: true }),
      'POST /api/github-app/accounts': () => Response.json({ account: { accountId: 6660, login: 'go0ndocks-co' }, connected: [] }),
    }));
    const client = mount(`/p/${P}/settings`);
    const section = await waitFor(() => { const s = sectionOf('repository'); expect(s.textContent).toContain('goondocks-co/myco'); return s; });
    expect(section.textContent).toContain('1 h ago by Ada');
    fireEvent.click(within(section).getByRole('button', { name: 'Change repository' }));
    const dialog = await screen.findByRole('dialog');
    const stranger = await within(dialog).findByText('Installed by an account this server has not approved: go0ndocks-co (an organization)');
    fireEvent.click(within(stranger.parentElement as HTMLElement).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(sent).toEqual([{ method: 'POST', path: '/api/github-app/accounts', body: { installationId: 666 } }]));
    expect(within(dialog).getByText('goondocks-co (an organization): owns the App')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Show the next accounts' })).toBeTruthy();
    fireEvent.click(await within(dialog).findByLabelText(/^Account(?::|$)/));
    expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual(['goondocks-co']);
    fireEvent.click(await screen.findByRole('option', { name: 'goondocks-co' }));
    await within(dialog).findByLabelText(/^Repository(?::|$)/);
    expect(within(dialog).getByRole('link', { name: 'Install the App in GitHub' }).getAttribute('href')).toBe('https://github.com/apps/myco-app/installations/new');
    expect(within(dialog).getByRole('link', { name: 'Choose goondocks-co’s repositories in GitHub' }).getAttribute('href')).toBe('https://github.com/organizations/goondocks-co/settings/installations/41');
    connected = { ...REPOSITORY, revision: 'rev_8', branch: 'newer' };
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(sectionOf('repository').textContent).toContain('newer'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save repository' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({ method: 'PUT', path: `${api}/repository`, body: { installationId: 41, repositoryId: 1296269, branch: 'main', revision: 'rev_7' } });
  });

  it('says why a Project with no repository did not connect by its remote, connects the one readable repository with one press, and names a remote connection', async () => {
    let match: unknown = { state: 'unreadable', remotes: ['github.com/goondocks-co/other'] };
    const { sent } = server(base({ [`${api}/repository`]: () => Response.json({ repository: null, disconnected: null, appConfigured: true }),
      [`${api}/repository/remote`]: () => Response.json({ match }),
      [`PUT ${api}/repository`]: () => Response.json({ repository: { ...REPOSITORY, updatedBy: 'myco:remote' }, disconnected: null, appConfigured: true }) }));
    mount(`/p/${P}/settings`);
    await screen.findByText(/^Its remote names github\.com\/goondocks-co\/other, which no installation of the App this server uses can read\./);
    expect(within(sectionOf('repository')).queryByRole('button', { name: /^Connect goondocks/ })).toBeNull();
    cleanup();
    match = { state: 'readable', remote: 'github.com/goondocks-co/myco', installationId: 41, repositoryId: 1296269, fullName: 'goondocks-co/myco', defaultBranch: 'main' };
    mount(`/p/${P}/settings`);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect goondocks-co/myco' }));
    await waitFor(() => expect(sent).toEqual([{ method: 'PUT', path: `${api}/repository`, body: { installationId: 41, repositoryId: 1296269, branch: 'main', revision: null } }]));
    cleanup();
    server(base({ [`${api}/repository`]: () => Response.json({ repository: { ...REPOSITORY, updatedBy: 'myco:remote' }, disconnected: null, appConfigured: true }) }));
    mount(`/p/${P}/settings`);
    await waitFor(() => expect(sectionOf('repository').textContent).toContain('1 h ago by its remote'));
  });

  it('disconnects only from its menu, behind a confirm that keeps a refusal in view and the connection it was asked about', async () => {
    let attempts = 0, connected = REPOSITORY;
    const { sent } = server(base({
      [`${api}/repository`]: () => Response.json({ repository: connected, disconnected: null, appConfigured: true }),
      [`DELETE ${api}/repository`]: () => (++attempts === 1 ? Response.json({ error: 'conflict', reason: 'This changed since the page read it. Refresh before saving again.' }, { status: 409 }) : Response.json({ removed: true })),
    }));
    const client = mount(`/p/${P}/settings`);
    await waitFor(() => expect(sectionOf('repository').textContent).toContain('main'));
    expect(within(sectionOf('repository')).queryByRole('button', { name: 'Disconnect' })).toBeNull();
    fireEvent.click(within(await openMenu('More for the repository')).getByRole('menuitem', { name: 'Disconnect repository' }));
    const dialog = await screen.findByRole('dialog');
    expect(sent).toEqual([]);
    connected = { ...REPOSITORY, revision: 'rev_8', branch: 'newer' };
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(sectionOf('repository').textContent).toContain('newer'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect repository' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('This changed since the page read it. Refresh before saving again.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect repository' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent).toEqual([
      { method: 'DELETE', path: `${api}/repository`, body: { revision: 'rev_7' } },
      { method: 'DELETE', path: `${api}/repository`, body: { revision: 'rev_7' } },
    ]);
  });
});

describe('access keys', () => {
  it('adds a key and shows it once: closing forgets it, and reopening offers the form again', async () => {
    const made = Promise.withResolvers<Response>();
    const { sent } = server(base({ [`POST ${api}/grants`]: () => made.promise }));
    mount(`/p/${P}/settings`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add access key' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: '  docs bot ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create key' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    made.resolve(Response.json({ key: `mycoext_${'x'.repeat(43)}`, id: 'eg_new' }, { status: 201 }));
    expect((await screen.findByTestId('key-once')).textContent).toBe(`mycoext_${'x'.repeat(43)}`);
    expect(screen.getByRole('dialog').textContent).toContain('/mcp');
    expect(screen.getByRole('dialog').textContent).toContain('Authorization: Bearer <key>');
    expect(sent).toEqual([{ method: 'POST', path: `${api}/grants`, body: { label: 'docs bot', expires_in_days: 365 } }]);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.textContent).not.toContain('mycoext_');
    fireEvent.click(screen.getByRole('button', { name: 'Add access key' }));
    expect(await screen.findByRole('button', { name: 'Create key' })).toBeTruthy();
    expect(screen.queryByTestId('key-once')).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it('rotates from the key\'s menu behind a confirm, then shows the new key once', async () => {
    const made = Promise.withResolvers<Response>();
    const { sent } = server(base({ [`POST ${api}/grants/eg_live1/rotate`]: () => made.promise }));
    mount(`/p/${P}/settings`);
    fireEvent.click(within(await openMenu('More for review bot')).getByRole('menuitem', { name: 'Replace with a new key' }));
    const confirm = await screen.findByRole('dialog');
    expect(confirm.textContent).toContain('the current one stops working at once');
    expect(sent).toEqual([]);
    const days = within(confirm).getByLabelText('Lifetime in days (1–365)');
    fireEvent.change(days, { target: { value: '400' } });
    expect((within(confirm).getByRole('button', { name: 'Make a new key' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(days, { target: { value: '180' } });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Make a new key' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    fireEvent.keyDown(confirm, { key: 'Escape' });
    made.resolve(Response.json({ key: `mycoext_${'y'.repeat(43)}`, id: 'eg_live2' }, { status: 201 }));
    expect((await screen.findByTestId('key-once')).textContent).toBe(`mycoext_${'y'.repeat(43)}`);
    expect(screen.getByRole('dialog').textContent).toContain('New access key');
    expect(sent).toEqual([{ method: 'POST', path: `${api}/grants/eg_live1/rotate`, body: { expires_in_days: 180 } }]);
  });

  it('revokes from the key\'s menu behind a confirm that keeps a refusal in view', async () => {
    let attempts = 0;
    const { sent } = server(base({ [`POST ${api}/grants/eg_live1/revoke`]: () => (++attempts === 1 ? new Response(null, { status: 503 }) : Response.json({ revoked: true })) }));
    mount(`/p/${P}/settings`);
    fireEvent.click(within(await openMenu('More for review bot')).getByRole('menuitem', { name: 'Revoke key' }));
    const confirm = await screen.findByRole('dialog');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Revoke key' }));
    expect((await within(confirm).findByRole('alert')).textContent).toBe('The server had a problem, and the change may not have been saved. Check before you try again.');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Revoke key' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent.map((s) => s.path)).toEqual([`${api}/grants/eg_live1/revoke`, `${api}/grants/eg_live1/revoke`]);
  });
});
