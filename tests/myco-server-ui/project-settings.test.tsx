/**
 * A project's settings: what Myco does there, the repository its code tasks
 * read, the access keys agents outside this server read it with, and release
 * tracking. Every change that ends something is confirmed from a menu, a key
 * is shown once, and a refusal stays in view.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { sqliteEnv } from '../myco-server/helpers/fixtures';
import { settingsWriter } from '@myco-server-worker/core/settings.js';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { keyWords } from '../../packages/myco-server/ui/src/features/admin/project/access-keys';
import { TASK_DESCRIPTIONS } from './task-fixture';
import { rawIdsIn } from '../helpers/raw-ids';

const ADA = 'mem_q3Vb8xRk2LmT7wYz';
const LIN = 'mem_Hn5-pC0dJfA9sE_u';
const P = 'proj_6d79636f3a3e1c0b8a2f4e7d9c150a11';
const ADMIN = { sub: '1', login: 'ada', member: { id: ADA, label: 'Ada', role: 'admin' as const } };
const MEMBER = { sub: '2', login: 'lin', member: { id: LIN, label: LIN, role: 'member' as const } };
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
  return render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /><Where /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
}

const sectionOf = (id: string) => document.getElementById(id) as HTMLElement;
async function openMenu(name: string) {
  fireEvent.keyDown(await screen.findByRole('button', { name }), { key: 'Enter' });
  return screen.findByRole('menu');
}

describe('a project\'s settings', () => {
  it('saves this Project’s numeric curation limit through the settings route', async () => {
    let value=5;
    const {sent}=server(base({
      [`${api}/capabilities`]:()=>Response.json({revisions:{},capabilityRevisions:{},capabilities:{cortex:true,spore_curation:true},settings:{'agent.spore_curation.daily_runs':value}}),
      'PUT /api/settings/agent.spore_curation.daily_runs':async init=>{value=JSON.parse(String(init?.body)).value;return Response.json({applied:true});},
    }));
    mount(`/p/${P}/settings`);
    const input=await screen.findByRole('spinbutton',{name:'Groups curated per day'});
    expect((input as HTMLInputElement).value).toBe('5');
    expect(screen.getByRole('switch',{name:'Curate overlapping spores'}).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText(/Off until you enable it|Include older spores/)).toBeNull();
    fireEvent.change(input,{target:{value:'20'}}); fireEvent.click(screen.getByRole('button',{name:'Save daily limit'}));
    await waitFor(()=>expect(sent).toEqual([{method:'PUT',path:'/api/settings/agent.spore_curation.daily_runs',body:{project_id:P,value:20}}]));
    await waitFor(()=>expect((screen.getByRole('button',{name:'Save daily limit'}) as HTMLButtonElement).disabled).toBe(true));
  });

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

  it('holds its people, what Myco does there, the repository, the access keys and release tracking, in that order, naming the project and never an id', async () => {
    server(base());
    mount(`/p/${P}/settings`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Project settings' })).toBeTruthy();
    // The page reads its project's name beside its own reads, and names it once the projects arrive.
    await waitFor(() => expect(document.body.textContent).toContain('How Myco works in Myco:'));
    const headings = await waitFor(() => {
      const found = [...document.querySelectorAll('[data-admin-page="project-settings"] h2')].map((h) => h.textContent);
      expect(found).toHaveLength(5);
      return found;
    });
    expect(headings).toEqual(['People', 'What Myco does here', 'Repository', 'Access keys', 'Release tracking']);
    expect(['capabilities', 'repository', 'access-keys', 'release-tracking'].every((id) => sectionOf(id) !== null)).toBe(true);
    await screen.findByText('review bot');
    await within(sectionOf('repository')).findByText('https://github.com/goondocks-co/myco');
    expect(rawIdsIn(document.body, ['[data-testid="location"]'])).toEqual([]);
  });

  it('disables an archived capability section with a restoration note and no misleading switches', async () => {
    const { sent } = server(base({
      '/api/projects': () => Response.json({ projects: [{ ...PROJECTS.projects[0], archivedAt: NOW, archivedBy: ADA }] }),
      [`${api}/capabilities`]: () => Response.json({ revisions: {}, capabilityRevisions: {}, settings: { 'agent.spore_curation.daily_runs': 5 }, capabilities: { cortex: false, canopy: false, vault_evolution: false } }),
    }));
    mount(`/p/${P}/settings`);
    expect(await screen.findByText("Archived: Myco does no work here until it's restored")).toBeTruthy();
    expect(sectionOf('capabilities').querySelector('fieldset')?.disabled).toBe(true);
    expect(within(sectionOf('capabilities')).queryAllByRole('switch')).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('shows all capabilities on with no stored rows and persists an explicit off through the switch', async () => {
    const e = sqliteEnv();
    e.sqlite.run('INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)', [P, 'Myco', NOW]);
    const writer = settingsWriter(e.db);
    const capabilities = await writer.capabilities(P);
    try {
      const { sent } = server(base({
        [`${api}/capabilities`]: () => Response.json({ revisions: {}, capabilityRevisions: {}, settings: { 'agent.spore_curation.daily_runs': 5 }, capabilities }),
        [`PUT ${api}/capabilities/cortex`]: async (init) => {
          const body = JSON.parse(String(init?.body)) as { enabled: boolean };
          await writer.setCapability(P, 'cortex', body.enabled, ADA, NOW);
          capabilities.cortex = body.enabled;
          return Response.json({ applied: true });
        },
      }));
      mount(`/p/${P}/settings`);
      for (const name of ['Context for sessions', 'Code map', 'Learning']) {
        expect((await screen.findByRole('switch', { name })).getAttribute('aria-checked')).toBe('true');
      }
      expect(e.sqlite.query('SELECT COUNT(*) AS n FROM project_capabilities WHERE project_id=?').get(P)).toEqual({ n: 0 });
      fireEvent.click(screen.getByRole('switch', { name: 'Context for sessions' }));
      await waitFor(() => expect(screen.getByRole('switch', { name: 'Context for sessions' }).getAttribute('aria-checked')).toBe('false'));
      expect(sent).toEqual([{ method: 'PUT', path: `${api}/capabilities/cortex`, body: { enabled: false } }]);
      expect(e.sqlite.query('SELECT enabled FROM project_capabilities WHERE project_id=? AND capability=?').get(P, 'cortex')).toEqual({ enabled: 0 });
    } finally { cleanup(); e.sqlite.close(); }
  });

  it('renames through the shared project mutation, refreshes the name and shows refusals in the dialog', async () => {
    let name = 'Myco';
    let refuse = true;
    const { sent } = server(base({
      '/api/projects': () => Response.json({ projects: [{ ...PROJECTS.projects[0], name }] }),
      [`PATCH ${api}`]: (init) => {
        if (refuse) return Response.json({ error: 'refused', reason: 'Try again later.' }, { status: 409 });
        name = JSON.parse(String(init?.body)).name;
        return Response.json({ projectId: P, name });
      },
    }));
    mount(`/p/${P}/settings`);
    await waitFor(() => expect(document.body.textContent).toContain('How Myco works in Myco:'));
    fireEvent.click(screen.getByRole('button', { name: 'Rename project' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rename Myco' });
    expect((within(dialog).getByLabelText('Name') as HTMLInputElement).value).toBe('Myco');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: '  My project  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename project', exact: true }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Something changed meanwhile, so nothing was saved. Reload the page and try again.');
    refuse = false;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename project', exact: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent).toEqual([
      { method: 'PATCH', path: api, body: { name: 'My project' } },
      { method: 'PATCH', path: api, body: { name: 'My project' } },
    ]);
    await waitFor(() => expect(document.body.textContent).toContain('How Myco works in My project:'));
    fireEvent.click(screen.getByRole('button', { name: 'Rename project' }));
    expect((within(await screen.findByRole('dialog')).getByLabelText('Name') as HTMLInputElement).value).toBe('My project');
  });

  it('offers no generated-skill switch even with stored historical admission', async () => {
    server(base());
    mount(`/p/${P}/settings`);
    expect(await screen.findByRole('switch', { name: 'Learning' })).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'Skills' })).toBeNull();
    expect(within(sectionOf('capabilities')).queryByRole('button', { name: 'Older' })).toBeNull();
    cleanup();
    const { sent } = server(base({ [`${api}/capabilities`]: () => Response.json({ revisions: {}, capabilityRevisions: {}, settings: { 'agent.spore_curation.daily_runs': 5 }, capabilities: { cortex: true, canopy: false, vault_evolution: true }, retiredCapabilities: { skills: true } }) }));
    mount(`/p/${P}/settings`);
    await screen.findByRole('switch', { name: 'Learning' });
    expect(screen.queryByRole('switch', { name: 'Skills' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Older capabilities' })).toBeNull();
    expect(sectionOf('capabilities').textContent).not.toContain('skills');
    expect(sent).toEqual([]);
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

  it('explains repository requirements on each code capability, allows enabling, and opens the connection form', async () => {
    let canopy = false;
    const { sent } = server(base({
      [`${api}/capabilities`]: () => Response.json({ revisions: {}, capabilityRevisions: {}, settings: { 'agent.spore_curation.daily_runs': 5 }, capabilities: { cortex: true, canopy, vault_evolution: true } }),
      [`${api}/repository`]: () => Response.json({ repository: null, disconnected: null, appConfigured: true }),
      [`PUT ${api}/capabilities/canopy`]: () => { canopy = true; return Response.json({ applied: true }); },
    }));
    mount(`/p/${P}/settings`);
    for (const [capability, requirement] of [
      ['canopy', 'Needs this project’s repository to read its code.'],
      ['vault_evolution', 'Learning from sessions runs now; connect the repository so learning from the code can run too.'],
    ]) {
      const row = await waitFor(() => {
        const found = document.querySelector(`[data-setting="capability.${capability}"]`) as HTMLElement | null;
        expect(found?.textContent).toContain(requirement!);
        return found!;
      });
      if (capability === 'canopy') expect(within(row).queryByRole('link', { name: 'Connect repository' })).toBeNull();
      else expect(within(row).getByRole('link', { name: 'Connect repository' }).getAttribute('href')).toBe(`/p/${P}/settings?connect=repository#repository`);
    }
    const learningRow = document.querySelector('[data-setting="capability.vault_evolution"]') as HTMLElement;
    expect(learningRow.textContent).toContain('On · Some tasks need a repository');
    expect(learningRow.textContent).not.toContain('Code tasks cannot run');
    const map = screen.getByRole('switch', { name: 'Code map' });
    fireEvent.click(map);
    await waitFor(() => expect(sent).toEqual([{ method: 'PUT', path: `${api}/capabilities/canopy`, body: { enabled: true } }]));
    const mapRow = document.querySelector('[data-setting="capability.canopy"]') as HTMLElement;
    await waitFor(() => expect(mapRow.textContent).toContain('On · Code tasks cannot run until a repository is connected'));
    expect(within(mapRow).getByRole('link', { name: 'Connect repository' })).toBeTruthy();
    fireEvent.click(within(mapRow).getByRole('link', { name: 'Connect repository' }));
    expect(await screen.findByRole('dialog', { name: 'Connect a repository' })).toBeTruthy();
    expect(screen.getByTestId('location').textContent).toBe(`/p/${P}/settings?connect=repository#repository`);
  });

  it('keeps session learning conditional when Learning is off without a repository', async () => {
    server(base({
      [`${api}/capabilities`]: () => Response.json({ revisions: {}, capabilityRevisions: {}, settings: { 'agent.spore_curation.daily_runs': 5 }, capabilities: { cortex: true, canopy: false, vault_evolution: false } }),
      [`${api}/repository`]: () => Response.json({ repository: null, disconnected: null, appConfigured: true }),
    }));
    mount(`/p/${P}/settings`);
    const row = (await screen.findByRole('switch', { name: 'Learning' })).closest('[data-setting="capability.vault_evolution"]') as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain('Learning from sessions runs once this is on; connect the repository so learning from the code can run too.'));
    expect(within(row).queryByRole('link', { name: 'Connect repository' })).toBeNull();
    expect(row.textContent).toContain('Off');
  });

  it('derives fully blocked copy from the capability’s own task subset', async () => {
    server(base({
      '/api/tasks': () => Response.json({ tasks: TASK_DESCRIPTIONS.map((task) => task.task === 'extract-curate' ? { ...task, capability: null } : task) }),
      [`${api}/repository`]: () => Response.json({ repository: null, disconnected: null, appConfigured: true }),
    }));
    mount(`/p/${P}/settings`);
    const row = (await screen.findByRole('switch', { name: 'Learning' })).closest('[data-setting="capability.vault_evolution"]') as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain('Needs this project’s repository to read its code.'));
    expect(row.textContent).toContain('On · Code tasks cannot run until a repository is connected');
    expect(row.textContent).not.toContain('Learning from sessions runs now');
  });

  it('names the available work and every repository-dependent task for another mixed subset', async () => {
    server(base({
      '/api/tasks': () => Response.json({ tasks: TASK_DESCRIPTIONS.map((task) => task.task === 'canopy-map' ? { ...task, capability: 'vault_evolution' } : task) }),
      [`${api}/repository`]: () => Response.json({ repository: null, disconnected: null, appConfigured: true }),
    }));
    mount(`/p/${P}/settings`);
    const row = (await screen.findByRole('switch', { name: 'Learning' })).closest('[data-setting="capability.vault_evolution"]') as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain('Learning from sessions runs now; connect the repository so updating the code map and learning from the code can run too.'));
    expect(row.textContent).toContain('On · Some tasks need a repository');
    expect(row.textContent).not.toContain('Code tasks cannot run');
  });

  it('names the connected repository and branch on every code capability, and which of its tasks reads it', async () => {
    server(base());
    mount(`/p/${P}/settings`);
    for (const [capability, reads] of [['canopy', 'It reads the code in goondocks-co/myco, on its main branch.'], ['vault_evolution', 'When you start learning from the code, Myco reads the code in goondocks-co/myco, on its main branch.']] as const) {
      const row = await waitFor(() => {
        const found = document.querySelector(`[data-setting="capability.${capability}"]`) as HTMLElement | null;
        expect(found?.textContent).toContain(reads);
        return found!;
      });
      expect(within(row).queryByRole('link', { name: 'Connect repository' })).toBeNull();
    }
  });

  it('uses the server task descriptions to decide which capability needs the repository', async () => {
    server(base({
      '/api/tasks': () => Response.json({ tasks: TASK_DESCRIPTIONS.map((task) => task.task === 'canopy-map'
        ? { ...task, capability: 'cortex' }
        : task.task === 'vault-seed' ? { ...task, capability: null } : task) }),
      [`${api}/repository`]: () => Response.json({ repository: null, disconnected: null, appConfigured: true }),
    }));
    mount(`/p/${P}/settings`);
    const context = (await screen.findByRole('switch', { name: 'Context for sessions' })).closest('[data-setting="capability.cortex"]') as HTMLElement;
    await waitFor(() => expect(context.textContent).toContain('Needs this project’s repository to read its code.'));
    const map = (screen.getByRole('switch', { name: 'Code map' })).closest('[data-setting="capability.canopy"]') as HTMLElement;
    const learning = (screen.getByRole('switch', { name: 'Learning' })).closest('[data-setting="capability.vault_evolution"]') as HTMLElement;
    expect(map.textContent).not.toContain('Needs this project’s repository');
    expect(learning.textContent).not.toContain('Needs this project’s repository');
  });

  it('shows an unavailable task catalogue before claiming an enabled capability is ready', async () => {
    server(base({ '/api/tasks': () => Response.json({ error: 'unavailable' }, { status: 503 }) }));
    mount(`/p/${P}/settings`);
    const learning = await screen.findByRole('switch', { name: 'Learning' });
    const row = learning.closest('[data-setting="capability.vault_evolution"]') as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain('On · Task requirements unavailable'));
    expect(row.textContent).toContain('Couldn’t check task requirements.');
  });

  it('shows an unreadable repository state on enabled code capabilities', async () => {
    server(base({ [`${api}/repository`]: () => Response.json({ error: 'unavailable' }, { status: 503 }) }));
    mount(`/p/${P}/settings`);
    const learning = await screen.findByRole('switch', { name: 'Learning' });
    const row = learning.closest('[data-setting="capability.vault_evolution"]') as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain('On · Repository status unavailable'));
    expect(row.textContent).toContain('Couldn’t check this project’s repository.');
    expect(within(row).queryByRole('link', { name: 'Connect repository' })).toBeNull();
  });

  it('a member is told the page is for an admin, and nothing an admin reads is asked', async () => {
    const { asked } = server(base({ '/auth/me': () => Response.json(dashboardMe(MEMBER)) }));
    mount(`/p/${P}/settings`);
    expect(await screen.findByTestId('admin-only')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asked.filter((line) => line.includes(`${api}/`))).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Preview one group' })).toBeNull();
  });

  it('leads the project\'s old access address to its access keys', async () => {
    server(base());
    mount(`/p/${P}/access`);
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/p/${P}/settings#access-keys`));
  });
});

describe('the repository', () => {
  it('says repository access needs the operator’s setup when the server holds no App key, and offers no connection', async () => {
    server(base({ [`${api}/capabilities`]: () => Response.json({ revisions: {}, capabilityRevisions: {}, settings: {}, capabilities: { canopy: true } }),
      [`${api}/repository`]: () => Response.json({ repository: REPOSITORY, disconnected: null, appConfigured: false }) }));
    mount(`/p/${P}/settings`);
    const setup = await screen.findByTestId('repository-setup');
    expect(setup.textContent).toContain('Settings → Repositories shows each remaining step.');
    expect(within(setup).getByRole('link', { name: 'Open the GitHub App setup →' }).getAttribute('href')).toBe('/settings/repositories#github-app');
    const row = (await screen.findByRole('switch', { name: 'Code map' })).closest('[data-setting="capability.canopy"]') as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain('On · Code tasks need repository access set up'));
    expect(within(row).queryByRole('link')).toBeNull();
    expect(within(sectionOf('repository')).queryByRole('button', { name: 'Change repository' })).toBeNull();
  });

  it('shows what is connected, offers only approved installations, and approves an account by its installation', async () => {
    const { sent } = server(base({
      [`PUT ${api}/repository`]: () => Response.json({ repository: REPOSITORY, disconnected: null, appConfigured: true }),
      'POST /api/github-app/accounts': () => Response.json({ account: { accountId: 6660, login: 'go0ndocks-co' }, connected: [] }),
    }));
    mount(`/p/${P}/settings`);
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
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save repository' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({ method: 'PUT', path: `${api}/repository`, body: { installationId: 41, repositoryId: 1296269, branch: 'main', revision: 'rev_7' } });
  });

  it('opens the connection form from a repository deep link, links to the install page when the App is installed nowhere, and closes it without leaving the request in the URL', async () => {
    server(base({ [`${api}/repository`]: () => Response.json({ repository: null, disconnected: null, appConfigured: true }),
      '/api/github-app/installations': () => Response.json({ ...INSTALLATIONS, installations: [], accounts: [], more: false }) }));
    mount(`/p/${P}/settings?connect=repository#repository`);
    const dialog = await screen.findByRole('dialog', { name: 'Connect a repository' });
    await within(dialog).findByText(/^The App is not installed on any account yet\./);
    expect(within(dialog).getByRole('link', { name: 'Install the App in GitHub' }).getAttribute('href')).toBe('https://github.com/apps/myco-app/installations/new');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByTestId('location').textContent).toBe(`/p/${P}/settings#repository`);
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

  it('says a person disconnected the repository and Myco will not reconnect it, offering only a connection by hand', async () => {
    let match: unknown = { state: 'readable', remote: 'github.com/goondocks-co/myco', installationId: 41, repositoryId: 1296269, fullName: 'goondocks-co/myco', defaultBranch: 'main' };
    server(base({ [`${api}/repository`]: () => Response.json({ repository: null, disconnected: { at: NOW - HOUR, by: ADA }, appConfigured: true }),
      [`${api}/repository/remote`]: () => Response.json({ match }) }));
    mount(`/p/${P}/settings`);
    const said = await screen.findByTestId('repository-disconnected');
    expect(said.textContent).toMatch(/^Ada disconnected this Project’s repository 1 h ago, so Myco will not reconnect it by itself\./);
    expect(await within(sectionOf('repository')).findByRole('button', { name: 'Connect goondocks-co/myco' })).toBeTruthy();
    cleanup();
    match = { state: 'unreadable', remotes: ['github.com/goondocks-co/other'] };
    mount(`/p/${P}/settings`);
    await screen.findByTestId('repository-disconnected');
    expect(within(sectionOf('repository')).getByRole('button', { name: 'Connect repository' })).toBeTruthy();
    await waitFor(() => expect(sectionOf('repository').textContent).not.toContain('then this Project connects by itself'));
  });

  it('disconnects only from its menu, behind a confirm that keeps a refusal in view', async () => {
    let attempts = 0;
    const { sent } = server(base({
      [`DELETE ${api}/repository`]: () => (++attempts === 1 ? Response.json({ error: 'conflict', reason: 'This changed since the page read it. Refresh before saving again.' }, { status: 409 }) : Response.json({ removed: true })),
    }));
    mount(`/p/${P}/settings`);
    await waitFor(() => expect(sectionOf('repository').textContent).toContain('main'));
    expect(within(sectionOf('repository')).queryByRole('button', { name: 'Disconnect' })).toBeNull();
    fireEvent.click(within(await openMenu('More for the repository')).getByRole('menuitem', { name: 'Disconnect repository' }));
    const dialog = await screen.findByRole('dialog');
    expect(sent).toEqual([]);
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
  it('lists the live keys with when they were added, by whom and last used, and the ended ones folded away', async () => {
    server(base());
    mount(`/p/${P}/settings`);
    const section = await waitFor(() => { const s = sectionOf('access-keys'); expect(s.textContent).toContain('review bot'); return s; });
    expect(section.textContent).toContain('Added 3 days ago by Ada · last used 2 h ago');
    expect(within(section).queryByText('old bot')).toBeNull();
    fireEvent.click(within(section).getByRole('button', { name: '1 ended key' }));
    expect((await within(section).findByText('old bot')).closest('[data-access-key]')!.textContent).toContain('replaced 1 h ago by Ada');
  });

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

  it('says why a key was not made, in the dialog', async () => {
    const { sent } = server(base({ [`POST ${api}/grants`]: () => Response.json({ error: 'bad_request', reason: 'label must be printable' }, { status: 400 }) }));
    mount(`/p/${P}/settings`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add access key' }));
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Zoë’s bot' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create key' }));
    expect((await screen.findByRole('alert')).textContent).toContain('without accents');
    expect(sent).toEqual([]);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '' } });
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Create key' }));
    expect((await within(screen.getByRole('dialog')).findByRole('alert')).textContent).toBe('The server could not make that change to the key.');
    expect(screen.queryByTestId('key-once')).toBeNull();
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

  it('words a key by how it stands, naming people only by name', () => {
    const names = (id: string | null) => (id === ADA ? 'Ada' : null);
    expect(keyWords(grant({ lastUsedAt: null }) as never, names, NOW)).toBe('Added 3 days ago by Ada · never used');
    expect(keyWords(grant({ createdBy: LIN, expiresAt: NOW + 3 * 24 * HOUR }) as never, names, NOW)).toBe('Added 3 days ago · last used 2 h ago · expires in 3d');
    expect(keyWords(grant({ revokedAt: NOW - HOUR, revokedBy: 'expiry' }) as never, names, NOW)).toBe('Added 3 days ago by Ada · expired 1 h ago');
    expect(keyWords(grant({ revokedAt: NOW - HOUR, revokedBy: ADA }) as never, names, NOW)).toBe('Added 3 days ago by Ada · revoked 1 h ago by Ada');
  });
});

for (const [endpoint, loadingNote, loadingStatus, failedNote, failedStatus] of [
  ['/api/tasks', 'Checking task requirements.', 'On · Checking task requirements', 'Couldn’t check task requirements.', 'On · Task requirements unavailable'],
  [`${api}/repository`, 'Checking this project’s repository.', 'On · Checking repository', 'Couldn’t check this project’s repository.', 'On · Repository status unavailable'],
]) it(`keeps repository readiness unknown while ${endpoint} is pending or fails`, async () => {
  let answer!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { answer = resolve; });
  server(base({
    [endpoint!]: () => pending,
    [`${api}/capabilities`]: () => Response.json({ revisions: {}, capabilityRevisions: {}, settings: { 'agent.spore_curation.daily_runs': 5 }, capabilities: { canopy: true } }),
  }));
  mount(`/p/${P}/settings`);
  const row = await waitFor(() => {
    const row = document.querySelector('[data-setting="capability.canopy"]') as HTMLElement;
    expect(row?.textContent).toContain(loadingNote!);
    return row;
  });
  expect(row.textContent).toContain(loadingStatus!);
  answer(Response.json({ error: 'unavailable' }, { status: 503 }));
  await waitFor(() => expect(row.textContent).toContain(failedNote!));
  expect(row.textContent).toContain(failedStatus!);
  expect(within(row).queryByRole('link', { name: 'Connect repository' })).toBeNull();
});
