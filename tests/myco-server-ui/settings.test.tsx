/**
 * Settings: what the server holds for every member, in eight sections, each
 * change written to its own leaf, the provider keys never shown after they are
 * stored, titling imported sessions as a switch, the short lists of people,
 * machines and repositories leading to their pages, and everything else folded
 * under Advanced.
 */
import { agentsServer, CURRENT_CAPABILITIES } from '../helpers/agents-list';
import { dashboardMe } from '../helpers/dashboard-permissions';
import { hostedStorage } from '../helpers/storage-answer';
import { dateTimeWords } from '@goondocks/myco-shared/time-words';
import { beforeAll, afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { ADVANCED_FOLDS, LEAF_FIELDS, LEAF_GROUPS, groupsOf } from '../../packages/myco-server/ui/src/features/admin/settings/catalogue';
import { deadlineWords, LeafControl, savedWords } from '../../packages/myco-server/ui/src/features/admin/settings/LeafControl';
import { isRetired } from '../../packages/myco-server/ui/src/features/admin/settings/retired';
import { effectiveSettings } from '../../packages/myco-server/src/core/settings-policies';
import { sqliteEnv } from '../myco-server/helpers/fixtures';
import { DEPLOYMENT_LEAVES, RETIRED_LEAVES } from '../../packages/myco-server/src/core/settings';
import { oldTabTarget } from '../../packages/myco-server/ui/src/features/admin/settings/SettingsPage';
import { liftsAt, policyWords, progressWords, waitingWords } from '../../packages/myco-server/ui/src/features/admin/settings/titling';
import { SETTINGS_SECTIONS } from '../../packages/myco-server/ui/src/routes/nav';
import { OUTCOME_TASKS, TASK_TIERS, TASK_WORDS, type RetainedTask } from '../../packages/myco-server/src/core/task-catalogue';

const taskName = (task: string): string => TASK_WORDS[task as RetainedTask].name;
import { rawIdsIn } from '../helpers/raw-ids';
import { settingsMoving } from '../../packages/myco-server/ui/src/hooks/use-settings';
import { QUICK_JOBS_DEFAULT_MODEL, QUICK_JOBS_MODELS, QUICK_JOBS_PROVIDERS, type EmbeddingSwitchStatus, type QuickJobsModelOption } from '../../packages/myco-shared/src/settings-contract';
import { SECRET_SLOTS } from '../../packages/myco-shared/src/secret-slots';
import { formatUsd } from '../../packages/myco-server/ui/src/lib/format';

const ADA = 'mem_q3Vb8xRk2LmT7wYz';
const LIN = 'mem_Hn5-pC0dJfA9sE_u';
const ME = { sub: '583231', login: 'ada', member: { id: ADA, label: 'Ada', role: 'admin' as const } };
const P_X = 'proj_6d79636f3a3e1c0b8a2f4e7d9c150a11';
const P_ARCHIVED = 'proj_a71a5c0e2b9d4f8e6c3a1b7d5e9f0c22';
const PROJECTS = { projects: [
  { projectId: P_X, name: 'Project X', createdAt: 0, sessionCount: 0, lastActivityAt: null, archivedAt: null, archivedBy: null },
  { projectId: P_ARCHIVED, name: 'Old thing', createdAt: 0, sessionCount: 0, lastActivityAt: null, archivedAt: 1, archivedBy: ADA },
] };
const MEMBERS = { members: [
  { id: ADA, label: 'Ada', role: 'admin', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 1 },
  // Joined without naming themselves: their label is their id.
  { id: LIN, label: LIN, role: 'member', linked: false, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 1 },
  { id: 'mem_harness', label: 'harness', role: 'admin', linked: false, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 0 },
] };
const NOW = Date.now();
const SECRET = 'sk-full-secret-value-1234567890';

/** What a hosted server stores nothing for the embedding leaves resolves them to. */
const HOSTED_EMBEDDING: Readonly<Record<string, unknown>> = { 'embedding.provider': 'workers-ai', 'embedding.model': '@cf/baai/bge-m3' };
/** What the server applies to a leaf nobody wrote. */
const defaults = new Map<string, unknown>();
beforeAll(async () => {
  const { serverEnv, sqlite } = sqliteEnv();
  for (const [leaf, row] of await effectiveSettings(serverEnv)) defaults.set(leaf, row.effective);
  sqlite.close();
});
const effectiveOf = (leaf: string): unknown => HOSTED_EMBEDDING[leaf] ?? defaults.get(leaf) ?? null;
/** One leaf as the server answers it, marked retired as the server marks it (`RETIRED_LEAVES`). */
const rowFor = (leaf: string) => ({
  leaf, configured: false, value: null as unknown, updatedAt: null as number | null, updatedBy: null as string | null, retired: RETIRED_LEAVES.has(leaf),
  stored: null, effective: effectiveOf(leaf), effectiveValue: effectiveOf(leaf), source: effectiveOf(leaf) === null ? 'unset' : 'default', state: 'active', reason: null,
  appliesTo: leaf === 'embedding.base_url' ? ['bun'] : ['cloudflare', 'bun'], revision: '0',
});
/** The embedding picker's choices on a hosted server whose index holds bge-m3 vectors. */
const SWITCH = 'Switching the embedding model rebuilds search for every source. Choose Switch to this model to rebuild it in the background while search keeps using the current one';
const HOSTED_CHOICES = {
  target: 'cloudflare',
  providers: [
    { id: 'workers-ai', label: 'Cloudflare Workers AI', defaultModel: '@cf/baai/bge-m3', customModels: false, credential: null, endpoint: { editable: false, url: null },
      models: [{ id: '@cf/baai/bge-m3', dimensions: 1024, refusal: null, rebuilds: false }, { id: '@cf/baai/bge-base-en-v1.5', dimensions: 768, refusal: SWITCH, rebuilds: true }] },
    { id: 'openrouter', label: 'OpenRouter', defaultModel: 'openai/text-embedding-3-small', customModels: false, credential: 'openrouter', endpoint: { editable: false, url: 'https://openrouter.ai/api/v1' },
      models: [{ id: 'openai/text-embedding-3-small', dimensions: 1536, refusal: SWITCH, rebuilds: true }, { id: 'baai/bge-m3', dimensions: 1024, refusal: SWITCH, rebuilds: true }] },
  ],
  selection: { provider: 'workers-ai', model: '@cf/baai/bge-m3', endpoint: null, dimensions: 1024 },
  reason: null,
  held: [{ model: '@cf/baai/bge-m3', dimensions: 1024 }],
  capacity: 1536,
  switchable: false,
  switch: null as EmbeddingSwitchStatus | null,
};
/** A switch to bge-base under way on that server, 120 of 400 sources in. */
const BUILDING: EmbeddingSwitchStatus = {
  id: '6f1c2a90-3b7d-4e5f-8a1b-2c3d4e5f6a7b', provider: 'workers-ai', providerLabel: 'Cloudflare Workers AI', model: '@cf/baai/bge-base-en-v1.5', dimensions: 768,
  from: { model: '@cf/baai/bge-m3', dimensions: 1024 }, state: 'building', reason: null, done: 120, total: 400, progress: 'ready', asOf: NOW, startedAt: NOW - 5 * 60_000,
  estimatedTokens: 60_000, estimatedUsd: 0.004, retryAt: null, stalled: null, passedOver: { count: 0, sources: [] },
};
/** The same server before search has built anything: every model that fits may be chosen. */
const UNBUILT_CHOICES = {
  ...HOSTED_CHOICES,
  providers: HOSTED_CHOICES.providers.map((p) => ({ ...p, models: p.models.map((m) => ({ ...m, refusal: null, rebuilds: false })) })),
  held: [],
  switchable: true,
};
/** The settings the page offers, and those it keeps under Older settings, as the server's flags decide. */
const LIVE_FIELDS = LEAF_FIELDS.filter((f) => !isRetired(f, rowFor(f.leaf)));
const RETIRED_FIELDS = [...RETIRED_LEAVES].map((leaf) => ({ leaf }));
/** Every provider Myco bundles for quick jobs, as the settings answer offers it, with its key in `key`. */
const providerChoices = (key = 'none') => QUICK_JOBS_PROVIDERS.map(({ id, label, family, slot, models }) => ({ id, label, family, slot, defaultModel: models[0]!.id, models, key }));
/** Who answers quick jobs on a hosted server that stores no address. */
const HOSTED_QUICK_JOBS = { answeredBy: 'included', offered: ['included', 'provider', 'address'], providers: providerChoices() };
const leaves = (over: Record<string, Partial<{ value: unknown; revision: string; updatedBy: string; updatedAt: number; retired: boolean; editableValue: unknown; retiredValue: Record<string, unknown> }>> = {}) => ({
  embedding: HOSTED_CHOICES,
  quickJobs: HOSTED_QUICK_JOBS,
  taskTiers: OUTCOME_TASKS.map((task) => ({ task, name: taskName(task), tier: TASK_TIERS[task], source: 'task' })),
  leaves: DEPLOYMENT_LEAVES.map((leaf) => {
    const f = { leaf };
    const o = over[f.leaf];
    return { ...rowFor(f.leaf), revision: o?.revision ?? '0', ...(o?.value !== undefined ? { stored: o.value, effective: o.value, effectiveValue: o.value, source: 'configured' } : {}), editableValue: o?.editableValue, retiredValue: o?.retiredValue, configured: o?.value !== undefined, value: o?.value ?? null, updatedAt: o?.updatedAt ?? null, updatedBy: o?.updatedBy ?? null, retired: o?.retired ?? RETIRED_LEAVES.has(f.leaf) };
  }),
});
const secrets = (anthropicConfigured: boolean) => ({ secrets: [
  { name: 'anthropic', configured: anthropicConfigured, readable: true, maskedValue: anthropicConfigured ? 's…c' : null, kind: anthropicConfigured ? 'subscription' : null, updatedAt: anthropicConfigured ? NOW : null, updatedBy: anthropicConfigured ? ADA : null },
  { name: 'codex', configured: false, readable: true, maskedValue: null, kind: null, updatedAt: null, updatedBy: null },
  { name: 'openai', configured: false, readable: true, maskedValue: null, kind: null, updatedAt: null, updatedBy: null },
  { name: 'openrouter', configured: false, readable: true, maskedValue: null, kind: null, updatedAt: null, updatedBy: null },
] });
const TITLING = { scheduledTasksEnabled: true, backfillEnabled: true, runsPerDay: 24, intervalSeconds: 900, directCallsPerMinute: null, runIn: ['active', 'idle'], overlap: 'queue', enabled: true, building: false, remaining: 12, owed: 0, usedToday: 3, inFlight: 1, completedToday: 2, failedToday: 0, waiting: null };

interface Sent { method: string; path: string; body: unknown; headers: Record<string, string> }
const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

function server(routes: Record<string, (init?: RequestInit, url?: URL) => Response | Promise<Response>>): { sent: Sent[] } {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    const pathname = url.pathname;
    const method = init?.method ?? 'GET';
    if (method !== 'GET') sent.push({ method, path: pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {})) });
    return routes[pathname]?.(init, url) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return { sent };
}

/** `GET /api/github-app` for a hosted Deployment that holds sign-in for its App but not yet its key. */
const APP_OWNER = { id: 9001, login: 'goondocks-co', type: 'Organization' as const };
const APP = { slug: 'myco-app', name: 'Myco (app)', owner: APP_OWNER };
const SETUP = { target: 'cloudflare', origin: null, clientId: 'Iv1.app', key: { state: 'key_absent' }, installations: null, projects: 1, connectedProjects: 0, repository: null, app: null };
const KEYED = { ...SETUP, app: APP, key: { state: 'ready', app: { ...APP, permissions: { contents: 'read', pull_requests: 'read', metadata: 'read' } }, missing: [] } };
/** The owner's own installation, used with no approval, and another account's, waiting for one. */
const INSTALLED = { installationId: 41, account: APP_OWNER, approved: true, owner: true, suspended: false };
const OTHER = { installationId: 42, account: { id: 4200, login: 'second-org', type: 'Organization' as const }, approved: false, owner: false, suspended: false };

const base = (extra: Record<string, (init?: RequestInit, url?: URL) => Response | Promise<Response>> = {}) => ({
  '/auth/me': () => Response.json(dashboardMe(ME)),
  '/api/projects': () => Response.json(PROJECTS),
  '/api/members': () => Response.json(MEMBERS),
  '/api/github-app': () => Response.json(SETUP),
  '/api/settings': () => Response.json(leaves({ 'cortex.digest.inject_on_session_start': { value: true, updatedBy: ADA, updatedAt: NOW - 2 * 3_600_000 } })),
  '/api/secrets': () => Response.json(secrets(true)),
  '/api/storage': () => Response.json(hostedStorage(NOW)),
  '/api/decision-models': () => Response.json({ answering: null, askedAgain: null, why: 'No decision model answers: no TypeSafe key is stored.', providers: [], thresholds: [], spend: { since: NOW, rows: [] } }),
  '/api/decisions': () => Response.json({ decisions: [], before: null, today: [], agreement: [] }),
  '/api/titling-backfill': () => Response.json(TITLING),
  '/api/agents': () => Response.json(agentsServer('working', { now: NOW }).list()),
  '/api/telemetry/keys': () => Response.json({ endpoint: 'https://myco.example', retentionDays: 30, keys: [] }),
  '/api/repositories': () => Response.json({ repositories: [], cursor: null }),
  '/api/github-app/remote-projects': () => Response.json({ remotes: [], next: null }),
  ...extra,
});

/** The element the selector names, or a throw that `waitFor` retries. */
function found(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`${selector} is not on the page`);
  return element;
}

/** Opens a design-system select by its label and picks one option, the way a person does. */
async function pick(label: string, option: string) {
  const proto = window.HTMLElement.prototype as unknown as { scrollIntoView?: () => void };
  proto.scrollIntoView ??= () => undefined;
  fireEvent.click(await screen.findByLabelText(new RegExp(`^${label}(?::|$)`)));
  fireEvent.click(await screen.findByRole('option', { name: option }));
}

function Where() {
  const location = useLocation();
  return <span data-testid="location">{`${location.pathname}${location.search}${location.hash}`}</span>;
}

function mount(path: string, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const proto = window.HTMLElement.prototype as unknown as { scrollIntoView?: () => void };
  proto.scrollIntoView ??= () => undefined;
  return render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /><Where /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
}

const location = () => screen.getByTestId('location').textContent;
/** Opens Advanced with every group unfolded. */
async function mountAdvanced(hash = '') {
  mount(`/settings/advanced${hash}`);
  await waitFor(() => expect(document.querySelectorAll('[data-fold]')).toHaveLength(ADVANCED_FOLDS.length));
  for (const fold of document.querySelectorAll<HTMLElement>('[data-fold] > div > button[aria-expanded="false"]')) fireEvent.click(fold);
}
const sectionsNav = () => screen.findByRole('navigation', { name: 'Settings sections' });
/** Opens a section from the tab strip. */
async function section(label: string) {
  fireEvent.click(within(await sectionsNav()).getByRole('link', { name: label }));
  await waitFor(() => expect(within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('link', { name: label }).getAttribute('aria-current')).toBe('page'));
}
/** The Advanced group each folded settings group sits in, by label. */
const FOLD_OF = new Map<string, string>([
  ...LEAF_GROUPS.flatMap((g) => (g.fold === undefined ? [] : [[g.label, ADVANCED_FOLDS.find((f) => f.id === g.fold)!.label] as [string, string]])),
  ['Size of each job', ADVANCED_FOLDS.find((f) => f.id === 'pace')!.label],
]);
/** A settings group's card by its label, opening its fold under Advanced first where it is folded. */
const group = (label: string) => waitFor(() => {
  const open = screen.queryByRole('group', { name: label });
  if (open !== null) return open;
  const names = [label, FOLD_OF.get(label)].filter((name): name is string => name !== undefined);
  const fold = screen.queryAllByRole('button').find((button) => button.getAttribute('aria-expanded') === 'false' && names.some((name) => button.textContent?.startsWith(name)));
  if (fold !== undefined) fireEvent.click(fold);
  throw new Error(`${label} is not open yet`);
});
/** One row of Connections by its name. */
const connection = (label: string): HTMLElement => {
  const row = screen.getAllByText(label).map((element) => element.closest<HTMLElement>('[data-connection]')).find((element) => element !== null);
  if (row === undefined || row === null) throw new Error(`${label} is not a connection on the page`);
  return row;
};
const statusOf = (leaf: string) => document.querySelector(`[data-setting-status="${leaf}"]`)?.textContent;
const SECTION_LABEL = Object.fromEntries(SETTINGS_SECTIONS.map((s) => [s.id, s.label])) as Record<string, string>;
/** The groups Models shows through its own steps rather than as a card of fields: quick jobs and the agent. */
const OWN_GROUPS = [...groupsOf('models').filter((g) => g.id !== 'embedding'), ...groupsOf('decisions').filter((g) => g.id === 'decision-order')];

describe('Settings, in eight sections', () => {
  it('names tasks in user words and offers a repair for a stored invalid tier', async () => {
    const { sent } = server(base({
      '/api/settings': () => Response.json({
        ...leaves(),
        taskTiers: OUTCOME_TASKS.map((task) => task === 'title-summary'
          ? { task, name: taskName(task), tier: null, source: 'invalid', error: 'invalid_task_tier', repair: 'reset-task', remedy: 'The stored size isn’t valid. Choose one, or reset it.' }
          : { task, name: taskName(task), tier: TASK_TIERS[task], source: 'task' }),
      }),
      '/api/settings/agent.tasks': () => Response.json({ applied: true }),
    }));
    mount('/settings/advanced#pace');
    const editor = within(await group('Size of each job'));
    const labels = OUTCOME_TASKS.map((task) => editor.getByRole('combobox', { name: new RegExp(`^${taskName(task)} size(?::|$)`) }));
    expect(labels).toHaveLength(OUTCOME_TASKS.length);
    expect(editor.getByText('Curate overlapping spores')).toBeTruthy();
    expect(editor.getByText('Curate stale plans')).toBeTruthy();
    expect(editor.queryByText('A task')).toBeNull();
    expect(statusOf('task-tier-title-summary')).toContain('The stored size isn’t valid. Choose one, or reset it.');
    fireEvent.click(editor.getByRole('button', { name: 'Reset Title and summarize sessions size' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PATCH', path: '/api/settings/agent.tasks', body: { task: 'title-summary', tier: null } });
  });

  it('offers a whole-document reset when task overrides are malformed', async () => {
    const { sent } = server(base({
      '/api/settings': () => Response.json({
        ...leaves({ 'agent.tasks': { value: [] } }),
        taskTiers: OUTCOME_TASKS.map((task) => ({ task, name: taskName(task), tier: null, source: 'invalid', error: 'invalid_task_tier', repair: 'reset-leaf', remedy: 'Reset task overrides to restore defaults.' })),
      }),
      '/api/settings/agent.tasks': () => Response.json({ applied: true }),
    }));
    mount('/settings/advanced#pace');
    const editor = within(await group('Size of each job'));
    expect(editor.queryByRole('button', { name: 'Reset Title and summarize sessions size' })).toBeNull();
    fireEvent.click(editor.getByRole('button', { name: 'Reset task overrides' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'DELETE', path: '/api/settings/agent.tasks' });
  });

  it('shows the API effective value and neutral reason on each settings section, with one clear action', async () => {
    const changed = {
      'cortex.spores.inject_on_prompt_submit': { stored: false, effective: true, state: 'invalid', source: 'default', reason: 'The stored switch is invalid; spores are served.' },
      'import.window_days': { stored: 99, effective: 7, state: 'inactive', source: 'task-override', reason: 'Importing past sessions is off.' },
      'backup.auto_interval_hours': { stored: 99, effective: 6, state: 'invalid', source: 'default', reason: 'The stored cadence is invalid; backups use six hours.' },
    };
    const { sent } = server(base({
      '/api/settings': () => Response.json({ ...leaves(), leaves: leaves().leaves.map((row) => {
        const change = changed[row.leaf as keyof typeof changed];
        return change === undefined ? row : { ...row, ...change, value: change.stored, effectiveValue: change.effective, configured: true, storedApplies: false };
      }) }),
      '/api/settings/import.window_days': () => Response.json({ applied: true }),
    }));
    await mountAdvanced();
    const spores = await screen.findByRole('switch', { name: 'Spores on every prompt' });
    expect(spores.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/Each hosted backup pauses database requests/).textContent).toContain('larger databases take longer');
    for (const [leaf, words] of [
      ['cortex.spores.inject_on_prompt_submit', 'This setting is on'],
      ['import.window_days', 'When active, Myco uses 7 days'],
      ['backup.auto_interval_hours', 'Myco uses 6 hours'],
    ]) {
      await waitFor(() => expect(statusOf(leaf!)).toContain(words!));
      const status = document.querySelector(`[data-setting-status="${leaf}"]`)!;
      expect(status.getAttribute('role')).toBeNull();
      expect(status.className).not.toContain('text-bad');
      const control = within(status.closest('[data-setting]') as HTMLElement);
      expect(control.getAllByRole('button', { name: /Clear the stored value/ })).toHaveLength(1);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Clear the stored value for Reach back at most' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'DELETE', path: '/api/settings/import.window_days' });
  });

  it('patches and resets one task tier while keeping newer sibling fields', async () => {
    const initial = {
      'title-summary': { reasoningLevel: 'low', schedule: { maxRunsPerDay: 4 }, harness: 'claude-code', model: 'haiku' },
      'canopy-map': { schedule: { intervalSeconds: 600 } },
    };
    let document: Record<string, unknown> = initial;
    const { sent } = server(base({
      '/api/settings': () => Response.json({
        ...leaves({ 'agent.tasks': { value: document } }),
        taskTiers: OUTCOME_TASKS.map((task) => {
          const override = document[task] as { reasoningLevel?: 'low' | 'default' | 'high' } | undefined;
          return { task, name: taskName(task), tier: override?.reasoningLevel ?? TASK_TIERS[task], source: override?.reasoningLevel ? 'task-override' : 'task' };
        }),
      }),
      '/api/settings/agent.tasks': (init) => {
        const { task, tier } = JSON.parse(String(init?.body)) as { task: string; tier: string | null };
        const entry = { ...(document[task] as Record<string, unknown> ?? {}) };
        if (tier === null) delete entry.reasoningLevel;
        else entry.reasoningLevel = tier;
        document = { ...document, [task]: entry };
        return Response.json({ applied: true });
      },
    }));
    mount('/settings/advanced#pace');
    const editor = within(await group('Size of each job'));
    expect(editor.getByText('Changed for this task')).toBeTruthy();
    document = {
      'title-summary': { reasoningLevel: 'low', schedule: { maxRunsPerDay: 7 }, harness: 'claude-code', model: 'sonnet' },
      'canopy-map': { schedule: { intervalSeconds: 900 }, harness: 'codex' },
    };
    await pick('Title and summarize sessions size', 'Large');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PATCH', path: '/api/settings/agent.tasks', body: { task: 'title-summary', tier: 'high' } });
    expect(document).toEqual({
      'title-summary': { reasoningLevel: 'high', schedule: { maxRunsPerDay: 7 }, harness: 'claude-code', model: 'sonnet' },
      'canopy-map': { schedule: { intervalSeconds: 900 }, harness: 'codex' },
    });
    fireEvent.click(editor.getByRole('button', { name: 'Reset Title and summarize sessions size' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ method: 'PATCH', path: '/api/settings/agent.tasks', body: { task: 'title-summary', tier: null } });
    expect(document).toEqual({
      'title-summary': { schedule: { maxRunsPerDay: 7 }, harness: 'claude-code', model: 'sonnet' },
      'canopy-map': { schedule: { intervalSeconds: 900 }, harness: 'codex' },
    });
    await waitFor(() => expect(statusOf('task-tier-title-summary')).toBe('Declared size'));
  });

  it('lists the sections as one strip of tabs, each at its own address, the first current on /settings', async () => {
    server(base());
    mount('/settings');
    const nav = await sectionsNav();
    const links = within(nav).getAllByRole('link');
    expect(links.map((a) => a.textContent)).toEqual(['Agents', 'People and machines', 'Repositories', 'Titles and search', 'Decisions', 'Connections', 'Storage', 'Advanced']);
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/settings', '/settings/people', '/settings/repositories', '/settings/models', '/settings/decisions', '/settings/connections', '/settings/storage', '/settings/advanced']);
    expect(links[0]!.getAttribute('aria-current')).toBe('page');
    // The strip never wraps: it scrolls in its own box.
    expect(nav.className).toContain('overflow-x-auto');
    await section('Advanced');
    expect(location()).toBe('/settings/advanced');
    expect(await group('Backups')).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Who does Myco’s work' })).toBeNull();
  });

  it('shows how full the database is, says why a figure is unknown, and dates what it shows when a refresh fails', async () => {
    let answer = hostedStorage(NOW);
    let fail = false;
    server(base({ '/api/storage': () => fail ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json(answer), '/api/settings/storage.plan': () => Response.json({ applied: true }) }));
    mount('/settings/storage');
    await screen.findByRole('region', { name: 'How full is the database?' });
    const now = () => screen.getByRole('region', { name: 'How full is the database?' });
    expect(now().textContent).toContain('420 MB');
    expect(now().textContent).toContain('3 MB a day');
    expect(now().textContent).toContain('Limit unknown. Cloudflare does not tell this server which plan it is on.');
    expect(screen.getByRole('group', { name: 'Space by kind of record' }).textContent).toContain('Captured eventsAbout 210 MB · 50%SearchSome of its tables are not counted.At least about 105 MB · 25%');
    expect(screen.getByRole('group', { name: 'Space by project' }).textContent).toContain('Project XAbout 252 MB · 60%');
    expect(document.body.textContent).not.toContain('Rows a day');
    expect(statusOf('storage.plan')).toContain('Not chosen yet. Choose Free or Paid');
    fail = true;
    fireEvent.click(within(await group('Which Cloudflare plan are you on?')).getByRole('combobox', { name: /^Cloudflare plan/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'Workers Free' }));
    // The plan is saved, but the figures beside it are the earlier ones: they are dated, with a way to read them again.
    const kept = await waitFor(() => { const found = document.querySelector<HTMLElement>('[data-read-stale]'); if (found === null) throw new Error('not said yet'); return found; });
    expect(kept.textContent).toContain(`from ${dateTimeWords(NOW)}`);
    fail = false;
    answer = { ...answer, plan: 'free', size: { state: 'known', value: 499_960_000 }, limit: { state: 'known', value: 500_000_000 }, reachesLimit: { state: 'estimated', at: NOW + 1000 } };
    fireEvent.click(within(kept).getByRole('button'));
    await waitFor(() => expect(now().textContent).toContain('of 500 MB; 40 KB left'));
    expect(document.querySelector('[data-read-stale]')).toBeNull();
    expect(now().textContent).toContain('Reaches its limitAround');
  });

  it('renders a control for every catalogued leaf across the sections, and names who saved a configured one, never by id', async () => {
    server(base());
    mount('/settings');
    let controls = 0;
    for (const s of SETTINGS_SECTIONS) {
      const groups = groupsOf(s.id).filter((g) => !OWN_GROUPS.includes(g));
      if (groups.length === 0) continue;
      await section(s.label);
      for (const g of groups) {
        const live = g.leaves.filter((f) => LIVE_FIELDS.includes(f));
        if (live.length === 0) continue;
        const card = await group(g.label);
        for (const f of live) {
          // The fixture is a hosted server: a leaf it does not offer, with nothing stored, is not shown.
          const offered = rowFor(f.leaf).appliesTo.includes('cloudflare');
          expect({ leaf: f.leaf, present: within(card).queryByLabelText(f.label) !== null }).toEqual({ leaf: f.leaf, present: offered });
          controls += 1;
        }
      }
    }
    expect(controls).toBe(LIVE_FIELDS.filter((f) => !OWN_GROUPS.some((g) => g.leaves.includes(f))).length);
    await section('Advanced');
    await group('What sessions receive');
    await group('How much at once');
    // Nothing stored: the field shows the server's default in words, so the status says only that it is the default.
    expect(statusOf('cortex.spores.inject_on_prompt_submit')).toBe('This setting is on (server default).');
    expect(statusOf('agent.scheduled_tasks_active_window_days')).toBe('Myco uses 14 days (server default).');
    expect(statusOf('agent.limits.concurrent_runs')).toBe('Myco uses no limit (not set).');
    expect((screen.getByLabelText('Tasks at once') as HTMLInputElement).placeholder).toBe('No limit');
    expect(screen.queryByRole('region', { name: 'Older settings' })).toBeNull();
    expect(rawIdsIn(document.body, ['[data-testid="location"]'])).toEqual([]);
  });

  it('places every group in exactly one section, each under Advanced in one of its groups, and leaves the lists to their own rows', () => {
    expect(new Set(LEAF_GROUPS.map((g) => g.id)).size).toBe(LEAF_GROUPS.length);
    for (const g of LEAF_GROUPS) expect(SECTION_LABEL[g.section]).toBeDefined();
    for (const id of ['people', 'repositories', 'connections'] as const) expect(groupsOf(id)).toEqual([]);
    for (const id of ['agents', 'models', 'advanced'] as const) expect(groupsOf(id).length).toBeGreaterThan(0);
    for (const g of LEAF_GROUPS) expect({ group: g.id, folded: g.fold !== undefined }).toEqual({ group: g.id, folded: g.section === 'advanced' });
  });

  it('saves a toggle on change and a typed leaf on blur, each to its own leaf', async () => {
    const { sent } = server(base({ '/api/settings/cortex.spores.inject_on_prompt_submit': () => Response.json({ applied: true }), '/api/settings/agent.scheduled_tasks_active_window_days': () => Response.json({ applied: true }) }));
    await mountAdvanced();
    // The server serves spores unless told not to, so with nothing stored the switch reads on, and a flip turns it off.
    const spores = await screen.findByRole('switch', { name: 'Spores on every prompt' });
    expect(spores.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(spores);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PUT', path: '/api/settings/cortex.spores.inject_on_prompt_submit', body: { value: false } });
    const window = await screen.findByLabelText('Treat a project as active for');
    fireEvent.change(window, { target: { value: '30' } });
    fireEvent.blur(window);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ method: 'PUT', path: '/api/settings/agent.scheduled_tasks_active_window_days', body: { value: 30 } });
  });

  it('names the embedding search uses on a hosted server that stores nothing, and writes a provider only with the model chosen for it', async () => {
    const { sent } = server(base({
      '/api/settings': () => Response.json({ ...leaves(), embedding: UNBUILT_CHOICES }),
      '/api/embedding': () => Response.json({ applied: true }),
    }));
    mount('/settings/models#embedding');
    await screen.findByLabelText('Embedding provider');
    await waitFor(() => expect(statusOf('embedding.provider')).toBe('Search uses Cloudflare Workers AI with bge-m3 (1024 dimensions).'));
    expect(screen.queryByLabelText('Embedding endpoint')).toBeNull();
    await pick('Embedding provider', 'OpenRouter');
    await waitFor(() => expect(statusOf('embedding.provider')).toContain('Choose a model below to switch search to OpenRouter.'));
    expect(sent).toEqual([]);
    await pick('Embedding model', 'baai/bge-m3 · 1024 dimensions');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PUT', path: '/api/embedding', body: { provider: 'openrouter', model: 'baai/bge-m3' } });
    expect(Object.keys(sent[0]!.headers).some((h) => h.startsWith('x-myco-'))).toBe(false);
  });

  it('offers to switch to a model that rebuilds search, explains it, and starts the switch only once confirmed', async () => {
    let answerEstimate: () => void = () => undefined;
    let held = false;
    const { sent } = server(base({
      '/api/embedding': () => Response.json({ applied: true }),
      '/api/embedding/switch': () => Response.json({ applied: true, switch: BUILDING }),
    }));
    const routed = globalThis.fetch;
    // The estimate answers only when the test lets it, so the dialog is seen before it has the total.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (new URL(href, 'https://s').pathname !== '/api/embedding/switch/estimate') return routed(input, init);
      await routed(input, init);
      await new Promise<void>((resolve) => { answerEstimate = resolve; held = true; });
      return Response.json({ applied: true, estimate: { provider: 'openrouter', model: 'baai/bge-m3', sources: 4_812, estimatedTokens: 2_400_000, estimatedUsd: 0.024,
        passedOver: { count: 1, sources: [{ projectId: P_X, projectName: 'Project X', type: 'plan', title: 'Release checklist', reason: 'its stored text is missing', anyModel: true }] }, progress: 'ready' } });
    }) as typeof fetch;
    mount('/settings/models#embedding');
    await waitFor(() => expect(statusOf('embedding.model')).toContain('Choosing another model offers to switch search to it'));
    await pick('Embedding provider', 'OpenRouter');
    await pick('Embedding model', 'baai/bge-m3 · 1024 dimensions · rebuilds search');
    const offer = await waitFor(() => found('[data-embedding-offer]'));
    expect(offer.textContent).toContain('bge-m3 rebuilds search: every source is read again with it, in the background. Search keeps working with bge-m3 meanwhile');
    expect(sent).toEqual([]);
    fireEvent.click(within(offer as HTMLElement).getByRole('button', { name: 'Switch to this model' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('OpenRouter charges $0.01 per million tokens');
    // Until the server's estimate is on the dialog, the switch cannot be confirmed.
    expect(dialog.textContent).toContain('Estimating what this switch reads and costs');
    expect((within(dialog).getByRole('button', { name: 'Switch to this model' }) as HTMLButtonElement).disabled).toBe(true);
    expect(sent).toEqual([{ method: 'POST', path: '/api/embedding/switch/estimate', body: { provider: 'openrouter', model: 'baai/bge-m3' }, headers: expect.any(Object) }]);
    await waitFor(() => expect(held).toBe(true));
    answerEstimate();
    await waitFor(() => expect(found('[data-switch-estimate]').textContent).toBe('It reads about 4,812 sources, about 2,400,000 tokens in all. Estimated cost: about $0.02.'));
    // The sources that will have no search by meaning are named before the switch can be agreed to.
    expect(within(dialog).getByText('This source has no search by meaning after the switch:')).toBeTruthy();
    expect(within(dialog).getByText('Plan “Release checklist” in Project X: its stored text is missing')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch to this model' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ method: 'POST', path: '/api/embedding/switch', body: { provider: 'openrouter', model: 'baai/bge-m3', confirm: true } });
  });

  it('keeps a switch from starting when the server cannot estimate it, and says so', async () => {
    const { sent } = server(base({
      '/api/embedding/switch/estimate': () => Response.json({ applied: false, reason: 'invalid_value', leaf: 'embedding.model', detail: 'No OpenRouter key is stored. Add one under Connections' }, { status: 400 }),
    }));
    mount('/settings/models#embedding');
    await waitFor(() => expect(statusOf('embedding.model')).toContain('Choosing another model offers to switch search to it'));
    await pick('Embedding provider', 'OpenRouter');
    await pick('Embedding model', 'baai/bge-m3 · 1024 dimensions · rebuilds search');
    fireEvent.click(within(await waitFor(() => found('[data-embedding-offer]'))).getByRole('button', { name: 'Switch to this model' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.textContent).toContain('No OpenRouter key is stored. Add one under Connections.'));
    expect((within(dialog).getByRole('button', { name: 'Switch to this model' }) as HTMLButtonElement).disabled).toBe(true);
    expect(sent.map((r) => r.path)).toEqual(['/api/embedding/switch/estimate']);
  });

  it('reads Settings again while a switch stands, and stops once it ends', () => {
    expect(settingsMoving({ ...leaves(), embedding: { ...HOSTED_CHOICES, switch: BUILDING } } as unknown as Parameters<typeof settingsMoving>[0])).toBe(true);
    expect(settingsMoving({ ...leaves(), embedding: { ...HOSTED_CHOICES, switch: null } } as unknown as Parameters<typeof settingsMoving>[0])).toBe(false);
  });

  it('reads Settings again while a changed quiet time is reaching sessions, and says what is in effect only until it has', () => {
    const answer = (rebuilding: boolean) => ({ ...leaves(), embedding: { ...HOSTED_CHOICES, switch: null }, leaves: [{ leaf: 'agent.titling_idle_close_minutes', learningDeadlines: { configured: 60, pending: rebuilding ? 60 : null, effective: rebuilding ? 120 : 60, rebuilding } }] }) as unknown as Parameters<typeof settingsMoving>[0];
    expect(settingsMoving(answer(true))).toBe(true);
    expect(settingsMoving(answer(false))).toBe(false);
    const moving = deadlineWords({ configured: 60, pending: 60, effective: 120, rebuilding: true })!;
    expect(moving).toBe('Sessions Myco hasn’t reached yet still wait 120 minutes. Myco is moving them to 60; new sessions and the ones it has reached already use 60.');
    expect(deadlineWords({ configured: 60, pending: null, effective: 60, rebuilding: false })).toBeNull();
    expect(deadlineWords(undefined)).toBeNull();
  });

  it('shows a switch that waits for its provider, one that has not moved, and the sources it left out, each saying why', async () => {
    const waiting: EmbeddingSwitchStatus = { ...BUILDING, retryAt: NOW + 4 * 60_000, reason: 'The new model\'s provider had a problem (HTTP 503). Myco tries again shortly.',
      stalled: 'Rebuilding search has not moved for 42 minutes: the last embedding run failed (“the provider timed out”).',
      passedOver: { count: 23, sources: [{ projectId: P_X, projectName: 'Project X', type: 'session', title: 'A very long session', reason: 'the model refused its text with HTTP 400', anyModel: false }] } };
    server(base({ '/api/settings': () => Response.json({ ...leaves(), embedding: { ...HOSTED_CHOICES, switch: waiting } }) }));
    mount('/settings/models#embedding');
    const panel = await waitFor(() => found('[data-embedding-waiting]'));
    expect(panel.textContent).toContain('Waiting');
    expect(panel.textContent).toMatch(/had a problem \(HTTP 503\)\. Myco tries again shortly\. Next try at \d{2}:\d{2}\./);
    expect(panel.textContent).toContain('Rebuilding search has not moved for 42 minutes: the last embedding run failed');
    expect(panel.textContent).toContain('23 sources will have no search by meaning once search moves to bge-base-en-v1.5:');
    expect(panel.textContent).toContain('Session “A very long session” in Project X: the model refused its text with HTTP 400');
    expect(panel.textContent).toContain('And 22 more sources.');
    // A model held off after a failure can be asked again at once.
    expect(within(panel).getByRole('button', { name: 'Try now' })).toBeTruthy();
  });

  it('shows a switch under way with its progress, what search uses meanwhile, and cancels it only once confirmed', async () => {
    const { sent } = server(base({
      '/api/settings': () => Response.json({ ...leaves(), embedding: { ...HOSTED_CHOICES, switch: BUILDING } }),
      [`/api/embedding/switch/${BUILDING.id}`]: () => Response.json({ applied: true, switch: null }),
    }));
    mount('/settings/models#embedding');
    const panel = await waitFor(() => found('[data-embedding-switch="building"]'));
    expect(panel.textContent).toContain('Rebuilding search with bge-base-en-v1.5 (768 dimensions): 120 of 400 sources done (30%).');
    expect(panel.textContent).toContain('Search keeps using bge-m3 until every source is done, then moves to bge-base-en-v1.5 on its own.');
    expect(panel.textContent).toContain('Estimated cost: under $0.01');
    expect((screen.getByLabelText('Embedding model') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(panel as HTMLElement).getByRole('button', { name: 'Cancel the switch' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Search keeps using bge-m3, so what you can find doesn’t change. What was built for bge-base-en-v1.5 so far is thrown away');
    expect(sent).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel the switch' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'DELETE', path: `/api/embedding/switch/${BUILDING.id}` });
  });

  it('says a switch is still counting its sources rather than showing a partial total as final', async () => {
    const counting = { ...BUILDING, progress: 'building' as const, done: 40, total: 40,
      passedOver: { count: 2, sources: [{ projectId: P_X, projectName: 'Project X', type: 'plan', title: 'Release checklist', reason: 'its stored text is missing', anyModel: true }] } };
    server(base({ '/api/settings': () => Response.json({ ...leaves(), embedding: { ...HOSTED_CHOICES, switch: counting } }) }));
    mount('/settings/models#embedding');
    const panel = await waitFor(() => found('[data-embedding-switch="building"]'));
    expect(panel.textContent).toContain('Rebuilding search with bge-base-en-v1.5 (768 dimensions): 40 sources done so far, still counting the rest.');
    expect(panel.textContent).not.toContain('of 40');
    expect(panel.textContent).toContain('Still counting the sources search by meaning will pass over: 2 sources so far.');
    expect(panel.textContent).not.toContain('will have no search by meaning once search moves');
    // No meter offers a share of a partial total, visually or to assistive technology.
    expect(within(panel as HTMLElement).queryByRole('meter')).toBeNull();
    expect((panel as HTMLElement).querySelector('[aria-valuemax]')).toBeNull();
  });

  it('shows the exact share on a meter once a switch\'s sources are all counted', async () => {
    server(base({ '/api/settings': () => Response.json({ ...leaves(), embedding: { ...HOSTED_CHOICES, switch: { ...BUILDING, progress: 'ready', done: 40, total: 60 } } }) }));
    mount('/settings/models#embedding');
    const panel = await waitFor(() => found('[data-embedding-switch="building"]'));
    const meter = within(panel as HTMLElement).getByRole('meter');
    expect([meter.getAttribute('aria-valuenow'), meter.getAttribute('aria-valuemax'), meter.getAttribute('aria-valuetext')]).toEqual(['40', '60', '40 of 60']);
    expect(panel.textContent).toContain('40 of 60 sources done (66%)');
  });

  it('shows a paused switch with its reason and resumes it', async () => {
    const paused = { ...BUILDING, state: 'paused' as const, reason: 'The new model\'s provider turned down its key (HTTP 401). Check the key under Connections, then resume.' };
    const { sent } = server(base({
      '/api/settings': () => Response.json({ ...leaves(), embedding: { ...HOSTED_CHOICES, switch: paused } }),
      [`/api/embedding/switch/${BUILDING.id}/resume`]: () => Response.json({ applied: true, switch: BUILDING }),
    }));
    mount('/settings/models#embedding');
    const panel = await waitFor(() => found('[data-embedding-switch="paused"]'));
    expect(panel.textContent).toContain('Rebuilding search with bge-base-en-v1.5 (768 dimensions) is paused at 120 of 400 sources done (30%).');
    expect(panel.textContent).toContain('HTTP 401');
    expect(panel.textContent).toContain('Search keeps using bge-m3 meanwhile.');
    fireEvent.click(within(panel as HTMLElement).getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'POST', path: `/api/embedding/switch/${BUILDING.id}/resume` });
  });

  it('shows a stored provider this server does not offer as not in use, with its remedy and a reset', async () => {
    server(base({
      '/api/settings': () => Response.json({ ...leaves(), leaves: leaves().leaves.map((row) => row.leaf === 'embedding.provider'
        ? { ...row, configured: true, value: 'ollama', stored: 'ollama', state: 'not-applicable', reason: 'Ollama is not offered on Cloudflare; this server offers Cloudflare Workers AI, OpenRouter. Reset the provider to use Cloudflare Workers AI.' }
        : row) }),
    }));
    mount('/settings/models#embedding');
    await waitFor(() => expect(statusOf('embedding.provider')).toContain('Reset the provider'));
    expect(screen.getByRole('button', { name: 'Clear the stored value for Embedding provider' })).toBeTruthy();
    expect(statusOf('embedding.provider')).toContain('Search uses Cloudflare Workers AI with bge-m3');
    expect(document.querySelector('[data-setting="embedding.provider"] [role="alert"]')).toBeNull();
  });

  it('shows a blank stored embedding model beside the running model and clears that leaf alone', async () => {
    const { sent } = server(base({
      '/api/settings': () => Response.json({ ...leaves(), leaves: leaves().leaves.map((row) => row.leaf === 'embedding.model'
        ? { ...row, configured: true, value: '', stored: '', storedApplies: false, state: 'invalid', reason: 'The blank stored model does not apply. Clear the stored value.' }
        : row) }),
    }));
    mount('/settings/models#embedding');
    await waitFor(() => expect(statusOf('embedding.model')).toContain('Search uses Cloudflare Workers AI with bge-m3'));
    expect(statusOf('embedding.model')).toContain('blank stored model');
    expect(document.querySelector('[data-setting="embedding.model"] [role="alert"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear the stored value for Embedding model' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'DELETE', path: '/api/settings/embedding.model' });
  });

  it('sends the read revision, reloads after conflict and displays the current saved value', async () => {
    let current = 'first';
    let revision = '7';
    let reads = 0;
    const { sent } = server(base({
      '/api/settings': () => { reads++; return Response.json(leaves({ 'instructions.template': { value: current, revision } })); },
      '/api/settings/instructions.template': () => {
        current = 'saved by another editor'; revision = '8';
        return Response.json({ applied: false, reason: 'conflict', leaf: 'instructions.template', revision: 8 }, { status: 409 });
      },
    }));
    mount('/settings/advanced#cortex');
    const field = await screen.findByLabelText('Session-start instructions');
    const row = field.closest('[data-setting]') as HTMLElement;
    fireEvent.change(field, { target: { value: 'my stale draft' } });
    fireEvent.click(within(row).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.headers['if-match']).toBe('7');
    await waitFor(() => expect((screen.getByLabelText('Session-start instructions') as HTMLTextAreaElement).value).toBe(current));
    expect(reads).toBeGreaterThan(1);
    expect(statusOf('instructions.template')).toContain('Review the current value');
    expect(within(row).getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
  });

  it('says the refusal in the person\'s words: a foreign leaf is named as not held, any other failure says what became of the change, and a bad number never leaves', async () => {
    const { sent } = server(base({
      '/api/settings/cortex.spores.inject_on_prompt_submit': () => Response.json({ applied: false, reason: 'not_deployment_tier', leaf: 'cortex.spores.inject_on_prompt_submit' }, { status: 400 }),
      '/api/settings/agent.scheduled_tasks_active_window_days': () => Response.json({ error: 'nope' }, { status: 503 }),
    }));
    await mountAdvanced();
    fireEvent.click(await screen.findByRole('switch', { name: 'Spores on every prompt' }));
    await waitFor(() => expect(statusOf('cortex.spores.inject_on_prompt_submit')).toBe('That setting is not held by the server.'));
    const limit = await screen.findByLabelText('Items per prompt');
    fireEvent.change(limit, { target: { value: '11' } });
    fireEvent.blur(limit);
    await waitFor(() => expect(statusOf('cortex.spores.max_per_prompt')).toBe('Enter a number from 0 to 10.'));
    const window = await screen.findByLabelText('Treat a project as active for');
    fireEvent.change(window, { target: { value: '20' } });
    fireEvent.blur(window);
    await waitFor(() => expect(statusOf('agent.scheduled_tasks_active_window_days')).toBe('The server had a problem, and the change may not have been saved. Check before you try again.'));
    expect(sent.map((s) => s.path)).toEqual(['/api/settings/cortex.spores.inject_on_prompt_submit', '/api/settings/agent.scheduled_tasks_active_window_days']);
  });


  it('saves the task overrides document on Save, and refuses one that is not JSON before it leaves', async () => {
    const { sent } = server(base({ '/api/settings/agent.tasks': () => Response.json({ applied: true }) }));
    mount('/settings/models#advanced');
    const doc = await screen.findByLabelText('Task overrides');
    const row = doc.closest('[data-setting]') as HTMLElement;
    fireEvent.change(doc, { target: { value: '{"title-summary":' } });
    fireEvent.click(within(row).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(statusOf('agent.tasks')).toBe('Enter the overrides as an object in braces, keyed by task name.'));
    fireEvent.change(doc, { target: { value: '{"title-summary": {"harness": "codex"}}' } });
    fireEvent.click(within(row).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ path: '/api/settings/agent.tasks', body: { value: { 'title-summary': { harness: 'codex' } } } });
  });

  it('adds and removes a path the code map leaves out, writing the whole list to its leaf', async () => {
    const { sent } = server(base({
      '/api/settings': () => Response.json(leaves({ 'cortex.canopy.exclude.patterns': { value: ['fixtures'], updatedBy: ADA, updatedAt: NOW } })),
      '/api/settings/cortex.canopy.exclude.patterns': () => Response.json({ applied: true }),
    }));
    mount('/settings/advanced#code-map');
    fireEvent.change(await screen.findByLabelText('Add to paths left out'), { target: { value: '**/*.generated.ts' } });
    fireEvent.click(within(screen.getByLabelText('Add to paths left out').closest('[data-setting]') as HTMLElement).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ body: { value: ['fixtures', '**/*.generated.ts'] } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove fixtures' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ body: { value: [] } });
  });

  /**
   * The 2.0 leaves, each written on its own and each leaving its siblings
   * alone. The silent-data-loss shape is a form that writes a whole settings
   * document: one field edited, every sibling overwritten with whatever the form
   * held. Each edit here produces exactly one request, naming exactly its own
   * leaf, carrying exactly its own value, and every other leaf still reads back
   * what the server holds afterwards.
   */
  it('writes each 2.0 leaf on its own and leaves every sibling reading what the server holds', async () => {
    const CONFIGURED: Record<string, unknown> = {
      'instructions.template': '# House rules',
      'retention.raw_days': 30,
      'import.window_days': 45,
      'import.max_sessions_per_harness': 25,
      'agent.limits.task_runs_per_hour': 6,
    };
    const held = { ...CONFIGURED };
    const { sent } = server(base({
      '/api/settings': () => Response.json(leaves(Object.fromEntries(Object.entries(held).map(([leaf, value]) => [leaf, { value, updatedAt: NOW, updatedBy: ADA }])))),
      '/api/settings/retention.raw_days': (init) => {
        held['retention.raw_days'] = JSON.parse(String(init!.body)).value;
        return Response.json({ applied: true });
      },
    }));
    mount('/settings?tab=records');

    const window = await screen.findByLabelText('Keep captured event text in the database for');
    expect((window as HTMLInputElement).value).toBe('30');
    fireEvent.change(window, { target: { value: '60' } });
    fireEvent.blur(window);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PUT', path: '/api/settings/retention.raw_days', body: { value: 60 } });
    expect(Object.keys(sent[0]!.body as object)).toEqual(['value']);

    await waitFor(() => expect((screen.getByLabelText('Keep captured event text in the database for') as HTMLInputElement).value).toBe('60'));
    for (const [groupLabel, label, leaf] of [
      ['What sessions receive', 'Session-start instructions', 'instructions.template'],
      ['Importing past sessions', 'Reach back at most', 'import.window_days'],
      ['Importing past sessions', 'At most, per agent', 'import.max_sessions_per_harness'],
      ['How much at once', 'Runs of one task per hour', 'agent.limits.task_runs_per_hour'],
    ] as const) {
      await group(groupLabel);
      const field = await screen.findByLabelText(label);
      expect({ leaf, value: (field as HTMLInputElement).value }).toEqual({ leaf, value: String(CONFIGURED[leaf]) });
    }
    expect(sent).toHaveLength(1);
  });

  /**
   * Every kind of control honours the read-only flag, not only the kinds the
   * catalogue happens to mark today: the catalogue carries no read-only
   * `select`, `text` or `textarea`, so one of each is rendered directly.
   */
  it.each(['toggle', 'number', 'text', 'textarea', 'select', 'json'] as const)('does not offer a read-only %s', async (kind) => {
    const field = { leaf: `probe.${kind}`, label: `Probe ${kind}`, kind, readOnly: true, options: ['a', 'b'] };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    server(base());
    render(
      <AppearanceProvider><QueryClientProvider client={client}><MemoryRouter>
        <LeafControl field={field} row={{ leaf: field.leaf, configured: true, value: kind === 'toggle' ? true : 'a', updatedAt: NOW, updatedBy: ADA }} />
      </MemoryRouter></QueryClientProvider></AppearanceProvider>,
    );
    const control = await screen.findByLabelText(field.label);
    const offered = control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement
      ? !control.readOnly && !control.disabled
      : !(control as HTMLButtonElement).disabled;
    expect({ kind, offered }).toEqual({ kind, offered: false });
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  /**
   * A setting nothing on the server reads any more is not offered. With no
   * value stored it is not shown at all; with one stored, it is listed under
   * "Older settings" at its section's foot, read-only, and never writes.
   */
  it('offers no retired settings or Older settings surface', async () => {
    expect(RETIRED_LEAVES.size).toBe(0);
    server(base());
    mount('/settings/advanced');
    await group('What sessions receive');
    expect(screen.queryByRole('region', { name: 'Older settings' })).toBeNull();
  });

  it('takes which settings are retired from the server\'s answer, not from a list of its own', async () => {
    server(base({
      '/api/settings': () => Response.json(leaves({
        'cortex.digest.tier': { value: 8000, updatedBy: ADA, updatedAt: NOW, retired: true },
      })),
    }));
    mount('/settings/models');
    await screen.findByText('Answered by');
    expect(screen.queryByRole('region', { name: 'Older settings' })).toBeNull();
  });

  it('shows every switch at the value the server applies while nothing is stored', async () => {
    server(base({ '/api/settings': () => Response.json(leaves()) }));
    await mountAdvanced();
    for (const [label, on] of [
      ['Instructions at session start', true], ['Instructions when a subagent starts', true], ['Plan nudge on every prompt', true],
      ['Spores on every prompt', true],
    ] as const) {
      const toggle = await screen.findByRole('switch', { name: label });
      expect({ label, on: toggle.getAttribute('aria-checked') === 'true' }).toEqual({ label, on });
    }
    expect(screen.queryByRole('switch', { name: 'Update the map on its own' })).toBeNull();
    expect(statusOf('cortex.instructions.inject_on_session_start')).toBe('This setting is on (server default).');
  });

  it('says what the server said was wrong with a value it refused', async () => {
    server(base({ '/api/settings/cortex.spores.max_per_prompt': () => Response.json({ applied: false, reason: 'invalid_value', leaf: 'cortex.spores.max_per_prompt', detail: 'expected a whole number' }, { status: 400 }) }));
    mount('/settings/advanced#cortex');
    const limit = await screen.findByLabelText('Items per prompt');
    fireEvent.change(limit, { target: { value: '3' } });
    fireEvent.blur(limit);
    await waitFor(() => expect(statusOf('cortex.spores.max_per_prompt')).toBe('The server refused that value: expected a whole number.'));
  });

  it('words where a value stands, naming a person only by a name', () => {
    const row = { leaf: 'x', configured: true, value: 1, updatedAt: NOW - 2 * 3_600_000, updatedBy: ADA };
    expect(savedWords(row, 'Ada', NOW)).toBe('Saved by Ada · 2 h ago');
    expect(savedWords(row, null, NOW)).toBe('Saved 2 h ago');
    expect(savedWords({ ...row, configured: false }, 'Ada', NOW)).toBe('Server default');
    expect(savedWords(undefined, null, NOW, '14 days')).toBe('Server default: 14 days');
  });
});

describe('older links to a Settings tab', () => {
  it('lead each tab to the section that holds its group now, at the group', () => {
    expect(oldTabTarget('secrets')).toBe('/settings/connections#credentials');
    expect(oldTabTarget('single-turn')).toBe('/settings/models#single-turn');
    expect(oldTabTarget('workers')).toBe('/settings#agents');
    expect(oldTabTarget('capabilities')).toBe('/settings/repositories#projects');
    expect(oldTabTarget('records')).toBe('/settings/advanced#records');
    expect(oldTabTarget('agent')).toBe('/settings');
    expect(oldTabTarget('backup')).toBe('/settings/advanced#backup');
    expect(oldTabTarget('maintenance')).toBe('/settings/advanced#maintenance');
    expect(oldTabTarget('cortex')).toBe('/settings/advanced#cortex');
    expect(oldTabTarget('scheduling')).toBe('/settings#scheduling');
    expect(oldTabTarget('embedding')).toBe('/settings/models#embedding');
    expect(oldTabTarget('nope')).toBe('/settings');
    for (const old of ['scheduling', 'limits', 'cortex', 'code-map', 'embedding', 'backup', 'maintenance', 'records', 'import', 'advanced']) {
      expect({ old, group: LEAF_GROUPS.some((g) => g.id === old) }).toEqual({ old, group: true });
    }
  });

  it('lead every older address to the place that holds its content now, and show that content', async () => {
    const byId = (id: string) => () => found(`#${CSS.escape(id)}`);
    const addresses: Array<[old: string, now: string, content: () => HTMLElement | Promise<HTMLElement>]> = [
      ['/settings?tab=secrets', '/settings/connections#credentials', byId('credentials')],
      ['/settings/capture?tab=secrets', '/settings/connections#credentials', byId('credentials')],
      ['/settings/access#github-app', '/settings/repositories#github-app', byId('github-app')],
      ['/settings/connections#github-app', '/settings/repositories#github-app', byId('github-app')],
      ['/settings/access#telemetry', '/settings/connections#telemetry', byId('telemetry')],
      ['/settings#single-turn', '/settings/models#single-turn', byId('single-turn')],
      ['/settings/advanced#agent-order', '/settings#agents', () => found('[data-agent-entry="claude-code"]')],
      ['/settings/models#workers', '/settings#agents', () => found('[data-agent-entry="claude-code"]')],
      ['/settings/advanced#model-sizes', '/settings#agents', () => found('[data-agent-entry="claude-code"]')],
      ['/settings/advanced#codex-profile', '/settings#agents', () => found('[data-agent-entry="claude-code"]')],
      ['/settings/models#decision-models', '/settings/decisions#decision-models', byId('decision-models')],
      ['/settings/people#runs', '/work/history#run-sign-ins', byId('run-sign-ins')],
      ['/settings/models#models-advanced', '/settings/advanced#advanced-settings', () => screen.findByRole('group', { name: 'Advanced' })],
      ['/settings#cortex', '/settings/advanced#cortex', () => screen.findByRole('switch', { name: 'Spores on every prompt' })],
      ['/settings/capture#import', '/settings/advanced#import', () => screen.findByLabelText('Reach back at most')],
      ['/settings/backups', '/settings/advanced#backups', () => screen.findByText(/Back up every/)],
      ['/settings/access', '/settings/people', () => screen.findByRole('group', { name: 'Who can sign in?' })],
      ['/settings/access#projects', '/settings/repositories#projects', () => screen.findByRole('link', { name: 'Access keys' })],
      ['/settings?tab=capabilities', '/settings/repositories#projects', () => screen.findByRole('link', { name: 'Access keys' })],
      ['/people#ownership', '/settings/advanced#ownership', () => screen.findByRole('heading', { name: 'Server owner' })],
      ['/people#raw-claims', '/settings/advanced#raw-claims', () => found('[data-fold="owner-actions"] [aria-expanded="true"]')],
    ];
    for (const [old, now, content] of addresses) {
      server(base({ '/auth/me': () => Response.json(dashboardMe({ ...ME, owner: true })), '/api/ownership': () => Response.json({ ownerMemberId: ADA, revision: 'owner-r1', candidates: [], proposalMemberId: null }) }));
      mount(old);
      await waitFor(() => expect({ old, now: location() }).toEqual({ old, now }));
      expect({ old, content: await waitFor(content).then(() => true, () => false) }).toEqual({ old, content: true });
      cleanup();
    }
    server(base());
    mount('/settings/access#projects');
    expect((await screen.findByRole('link', { name: 'Access keys' })).getAttribute('href')).toBe(`/p/${P_X}/settings#access-keys`);
  });

  it('land on a list’s place once it has loaded, even when the list is empty, and lead a member who is not an admin there too', async () => {
    const proto = window.HTMLElement.prototype as unknown as { scrollIntoView?: () => void };
    const original = proto.scrollIntoView;
    const scrolled: string[] = [];
    proto.scrollIntoView = function (this: HTMLElement) { scrolled.push(this.id); };
    try {
      for (const [old, anchor] of [['/settings?tab=secrets', 'credentials'], ['/settings/access#telemetry', 'telemetry']]) {
        server(base({ '/api/secrets': () => Response.json(secrets(false)) }));
        mount(old!);
        await waitFor(() => expect(scrolled).toContain(anchor));
        expect(document.querySelector('[data-connection="key"], [data-connection="telemetry"]')).toBeNull();
        cleanup();
      }
      server(base({ '/auth/me': () => Response.json(dashboardMe({ ...ME, member: { ...ME.member, role: 'member' as const } })) }));
      mount('/settings?tab=secrets');
      await waitFor(() => expect(location()).toBe('/settings/connections#credentials'));
    } finally { proto.scrollIntoView = original; }
  });
});

describe('Titles and search', () => {
  it('names a decision provider this dashboard does not know, and offers no key change until the stored keys are read', async () => {
    let readable = false;
    server(base({
      '/api/decision-models': () => Response.json({ answering: 'nova', askedAgain: null, why: 'Nova answers.', spend: { since: NOW, rows: [] },
        providers: [{ id: 'nova', label: 'Nova by Example', model: 'nova-2', standing: 'warming', hold: { reason: 'asleep', since: null, retryAt: null }, sends: 'The prompt goes to Example.' }],
        thresholds: [{ use: 'another_use', provider: 'nova', model: 'nova-2', itemsPerRequest: 1, requestsAtOnce: 1, threshold: 0.6, inUse: true }] }),
      '/api/secrets': () => readable ? Response.json(secrets(true)) : Response.json({ error: 'internal' }, { status: 500 }),
    }));
    mount('/settings/decisions#decision-models');
    const section = await waitFor(() => { const found = document.querySelector<HTMLElement>('#decision-models'); expect(found?.textContent).toContain('Nova by Example'); return found!; });
    expect(section.textContent).toContain('nova-2 · warming: asleep.');
    expect(section.textContent).toContain('another_use: 0.6 with nova-2');
    await within(section).findByRole('alert');
    expect(within(section).queryByRole('button', { name: /TypeSafe key/ })).toBeNull();
    readable = true;
    fireEvent.click(within(section).getByRole('button', { name: 'Retry' }));
    expect(await within(section).findByRole('button', { name: 'Add TypeSafe key' })).toBeTruthy();
  });

  it('says what each quick-jobs answerer costs and needs, returns to the included model by clearing an address, and saves a new address with its model in one write', async () => {
    let answeredBy = 'address';
    const address = { 'single_turn.base_url': { value: 'http://localhost:1234/v1' }, 'single_turn.model': { value: 'qwen3' } };
    const { sent } = server(base({
      '/api/settings': () => Response.json({ ...leaves(answeredBy === 'address' ? address : {}), quickJobs: { ...HOSTED_QUICK_JOBS, answeredBy } }),
      '/api/quick-jobs/answerer': () => { answeredBy = 'included'; return Response.json({ applied: true }); },
    }));
    mount('/settings/models');
    const help = () => document.querySelector('[data-quick-jobs-help]')?.textContent ?? '';
    await waitFor(() => expect(help()).toContain('It costs what that service charges'));
    expect((screen.getByLabelText('Address') as HTMLInputElement).value).toBe('http://localhost:1234/v1');
    expect(screen.getByRole('button', { name: 'Add key' })).toBeTruthy();
    await pick('Answered by', 'Cloudflare (included)');
    await waitFor(() => expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual(['PUT /api/quick-jobs/answerer']));
    expect(sent[0]!.body).toEqual({ provider: null });
    expect(JSON.parse(sent[0]!.headers['if-match']!)).toEqual({ 'single_turn.provider': 0, 'single_turn.base_url': 0, 'single_turn.model': 0 });
    await waitFor(() => expect(help()).toContain('No extra key or runner is needed. Your Cloudflare plan includes some use each day; past that, a paid plan is billed'));
    expect(screen.queryByLabelText('Address')).toBeNull();
    await pick('Answered by', 'My own model address');
    expect(await screen.findByLabelText('Address')).toBeTruthy();
    expect(statusOf('quick-jobs')).toBe('Cloudflare (included) still answers until the address and model are saved.');
    expect(sent).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'http://localhost:1234/v1' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'qwen3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save address and model' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ method: 'PUT', path: '/api/quick-jobs/answerer', body: { address: { base_url: 'http://localhost:1234/v1', model: 'qwen3' } } });
    expect(JSON.parse(sent[1]!.headers['if-match']!)).toEqual({ 'single_turn.provider': 0, 'single_turn.base_url': 0, 'single_turn.model': 0 });
  });

  it('lists each bundled provider by name, chooses one in one write, and shows its model and whether its key can answer', async () => {
    const anthropic = QUICK_JOBS_PROVIDERS.find((provider) => provider.id === 'anthropic')!;
    const answering = (key: string) => ({ ...HOSTED_QUICK_JOBS, answeredBy: 'provider', providers: providerChoices(key),
      provider: { id: anthropic.id, model: anthropic.models[0]!.id, defaultModel: anthropic.models[0]!.id, models: anthropic.models } });
    let quickJobs: Record<string, unknown> = { ...HOSTED_QUICK_JOBS, answeredBy: 'address' };
    const { sent } = server(base({
      '/api/settings': () => Response.json({ ...leaves(), quickJobs }),
      '/api/quick-jobs/answerer': () => { quickJobs = answering('none'); return Response.json({ applied: true }); },
    }));
    mount('/settings/models');
    fireEvent.click(await screen.findByLabelText(/^Answered by(?::|$)/));
    expect((await screen.findAllByRole('option')).map((option) => option.textContent))
      .toEqual(['Cloudflare (included)', ...QUICK_JOBS_PROVIDERS.map((provider) => provider.label), 'My own model address']);
    fireEvent.click(screen.getByRole('option', { name: anthropic.label }));
    await waitFor(() => expect(sent.map(({ method, path, body }) => ({ call: `${method} ${path}`, body }))).toEqual([{ call: 'PUT /api/quick-jobs/answerer', body: { provider: anthropic.id } }]));
    expect(Object.keys(JSON.parse(sent[0]!.headers['if-match']!)).sort()).toEqual(['single_turn.base_url', 'single_turn.model', 'single_turn.provider']);
    await waitFor(() => expect(document.querySelector('[data-quick-jobs-help]')?.textContent)
      .toBe('Anthropic’s Claude answers. Billed to your Anthropic API key. It needs that key, listed under Connections.'));
    expect(screen.getByLabelText(/^Anthropic model(?::|$)/).textContent).toContain(anthropic.models[0]!.id);
    expect(screen.queryByLabelText('Address')).toBeNull();
    expect(statusOf('quick-jobs-provider-key')).toBe('None stored. Quick jobs need an Anthropic API key.');
    expect(screen.getByRole('button', { name: 'Add key' })).toBeTruthy();

    cleanup();
    server(base({ '/api/settings': () => Response.json({ ...leaves({ 'single_turn.provider': { value: anthropic.id } }), quickJobs: answering('subscription') }) }));
    mount('/settings/models');
    await waitFor(() => expect(statusOf('quick-jobs-provider-key')).toBe('Quick jobs need an Anthropic API key. The stored key is a subscription token.'));
    expect(screen.getByRole('button', { name: 'Replace key' })).toBeTruthy();
  });

  it('lists each Cloudflare model with its price under the included answerer, stores a chosen one, and removes it when the default is chosen again', async () => {
    let model: string | null = null;
    const other = QUICK_JOBS_MODELS.find((option) => option.id !== QUICK_JOBS_DEFAULT_MODEL)!;
    const words = (option: QuickJobsModelOption) => `${option.id.split('/').at(-1)}${option.id === QUICK_JOBS_DEFAULT_MODEL ? ' (default)' : ''} · ${formatUsd(option.usdPerMillionInput)} in, ${formatUsd(option.usdPerMillionOutput)} out per million tokens`;
    const { sent } = server(base({
      '/api/settings': () => Response.json({ ...leaves(model === null ? {} : { 'single_turn.model': { value: model } }),
        quickJobs: { ...HOSTED_QUICK_JOBS, included: { model: model ?? QUICK_JOBS_DEFAULT_MODEL, defaultModel: QUICK_JOBS_DEFAULT_MODEL, models: QUICK_JOBS_MODELS } } }),
      '/api/settings/single_turn.model': (init) => { model = init?.method === 'DELETE' ? null : JSON.parse(String(init!.body)).value; return Response.json({ applied: true }); },
    }));
    mount('/settings/models');
    fireEvent.click(await screen.findByLabelText(/^Cloudflare model(?::|$)/));
    expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual(QUICK_JOBS_MODELS.map(words));
    // Who is billed is said once, by the answerer.
    expect(document.querySelector('[data-setting="quick-jobs-model"]')!.textContent).not.toContain('billed');
    fireEvent.click(screen.getByRole('option', { name: words(other) }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PUT', path: '/api/settings/single_turn.model', body: { value: other.id } });
    await waitFor(() => expect(screen.getByLabelText(/^Cloudflare model(?::|$)/).textContent).toContain(other.id.split('/').at(-1)));
    await pick('Cloudflare model', words(QUICK_JOBS_MODELS.find((option) => option.id === QUICK_JOBS_DEFAULT_MODEL)!));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ method: 'DELETE', path: '/api/settings/single_turn.model' });
  });

  it('offers no Cloudflare model while an address answers quick jobs', async () => {
    server(base({
      '/api/settings': () => Response.json({ ...leaves({ 'single_turn.base_url': { value: 'http://localhost:1234/v1' }, 'single_turn.model': { value: 'qwen3' } }),
        quickJobs: { ...HOSTED_QUICK_JOBS, answeredBy: 'address', included: { model: QUICK_JOBS_DEFAULT_MODEL, defaultModel: QUICK_JOBS_DEFAULT_MODEL, models: QUICK_JOBS_MODELS } } }),
    }));
    mount('/settings/models');
    expect(await screen.findByLabelText('Address')).toBeTruthy();
    expect(screen.queryByLabelText(/^Cloudflare model(?::|$)/)).toBeNull();
  });

  it('keeps quick jobs and search, and nothing about agents or who pays', async () => {
    server(base());
    mount('/settings/models');
    expect(await screen.findByRole('group', { name: 'Search' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Quick jobs' })).toBeTruthy();
    expect(document.querySelector('#decision-models, #workers, [data-agent-entry], [data-fold]')).toBeNull();
  });
});

describe('Decisions', () => {
  const at = NOW - 60_000;
  const found = (id: string, title: string | null, was: number, likely: number) => ({ kind: 'spore', id, title, was, likely });
  const search = { id: '00000000-0000-4000-8000-000000000001', projectId: 'proj_1', at, use: 'search_order', provider: 'jev', model: 'jev-1.16.0', acted: true, about: { spore: null, text: 'outbox lease' }, verdict: null as string | null, pick: null as number | null,
    items: [found('a', 'Raise the limit', 2, 0.91), found('b', 'Check the lease', 0, 0.4), found('c', null, 1, 0.1)] };
  const note = { ...search, id: '00000000-0000-4000-8000-000000000002', use: 'same_lesson', acted: false, about: { spore: 's', text: 'Retry once' }, items: [found('d', 'Retry twice', 0, 0.2)] };

  it('lists what was decided, takes Right or Wrong with what should be first, and shows agreement once there are enough answers', async () => {
    let row = search, answered = 19;
    const { sent } = server(base({
      '/api/decisions': () => Response.json({ decisions: [row, note], before: null, today: [{ use: 'search_order', made: 3, acted: 1 }], agreement: [{ provider: 'jev', model: 'jev-1.16.0', right: 15, answered }] }),
      [`/api/decisions/${search.id}/answer`]: (init) => { row = { ...row, ...JSON.parse(String(init!.body)) }; answered = 20; return Response.json({ answered: true }); },
    }));
    mount('/settings/decisions');
    const asked = within(await screen.findByRole('group', { name: 'Is the first result right? outbox lease' }));
    expect(document.body.textContent).toContain('In the last 24 hours: 3 searches checked, the first result changed in 1.');
    expect(document.body.textContent).toContain('Search. Moved a result from place 3 to first.');
    expect(document.body.textContent).toContain('Saved note. Nothing there already said it.');
    expect(document.body.textContent).toContain('19 answered so far.');
    fireEvent.click(asked.getByRole('button', { name: 'Show why' }));
    expect(document.body.textContent).toContain('1. Raise the limit (was 3)91%');
    expect(document.body.textContent).toContain('3. A record that is no longer here (was 2)10%');
    fireEvent.click(asked.getByRole('button', { name: 'Wrong' }));
    await screen.findByRole('combobox', { name: /Which one should be first/ });
    expect(document.body.textContent).toContain('Jev by TypeSafe, jev-1.16.0: 15 of 20 right');
    await pick('Which one should be first\\?', 'Check the lease');
    await waitFor(() => expect(sent.map(({ body }) => body)).toEqual([{ verdict: 'wrong', pick: null }, { verdict: 'wrong', pick: 1 }]));
    fireEvent.click(asked.getByRole('button', { name: 'Wrong' }));
    await waitFor(() => expect(sent.at(-1)!.body).toEqual({ verdict: null, pick: null }));
  });
});

describe('Decision models', () => {
  it('moves a model first against the revision read, and tries one on the answered decisions page by page', async () => {
    const model = (id: string, label: string, standing: string) => ({ id, label, model: `${id}-1`, standing, hold: null, sends: 'What is sent.' });
    let clef = 'next';
    const { sent } = server(base({
      '/api/decision-models': () => Response.json({ answering: 'jev', askedAgain: null, why: 'Jev answers.', providers: [model('jev', 'Jev by TypeSafe', 'answering'), model('clef', 'Clef on Workers AI', clef)], thresholds: [], spend: { since: NOW, rows: [] } }),
      '/api/settings/decisions.first_model': () => Response.json({ applied: true }),
      '/api/decisions/compare': (init) => Response.json(JSON.parse(String(init!.body)).before === null
        ? { model: 'clef-1', asked: 5, right: 4, wasRight: 3, unanswered: null, before: '1:x' } : { model: clef = 'held', asked: 2, right: 1, wasRight: 2, unanswered: 'no_answer', before: null }),
    }));
    mount('/settings/decisions');
    fireEvent.click(await screen.findByRole('button', { name: 'Move first: Clef on Workers AI' }));
    await waitFor(() => expect(sent[0]).toMatchObject({ method: 'PUT', path: '/api/settings/decisions.first_model', body: { value: 'clef' }, headers: { 'if-match': '0' } }));
    expect(screen.queryByRole('button', { name: 'Move first: Jev by TypeSafe' })).toBeNull();
    fireEvent.click(within(found('[data-decision-compare="clef"]')).getByRole('button', { name: 'Try it on your answers' }));
    await waitFor(() => expect(found('[data-decision-compare="clef"]').textContent).toBe('Asked 7 you answered. Clef on Workers AI got 5 right; the model that made them got 5. It stopped answering before the end.'));
    expect(sent.slice(1).map(({ body }) => body)).toEqual([{ provider: 'clef', before: null }, { provider: 'clef', before: '1:x' }]);
  });
});

describe('Advanced', () => {
  it('folds every group with one line on what it holds and whether it was changed', async () => {
    server(base({ '/api/settings': () => Response.json(leaves({ 'backup.auto_interval_hours': { value: null, updatedBy: ADA, updatedAt: NOW } })) }));
    mount('/settings/advanced');
    await waitFor(() => {
      const states = Object.fromEntries([...document.querySelectorAll<HTMLElement>('[data-fold]')].map((fold) => [fold.dataset.fold, fold.querySelector('[data-fold-state]')?.textContent]));
      expect(states).toEqual({ pace: 'All default', 'sessions-given': 'All default', 'new-and-past': 'imported sessions get titles',
        kept: 'All default', backups: 'Automatic backups off · Changed by Ada just now', upkeep: 'All default', 'owner-actions': 'Rarely needed' });
    });
    expect(document.querySelector('[data-fold="backups"]')!.textContent).toContain('A scheduled backup pauses the dashboard while it runs');
    expect(document.querySelector('[data-fold="backups"]')!.textContent).toContain('Cloudflare can also put the database back to a recent point without one.');
    expect(document.querySelector('[data-fold="kept"]')!.textContent).toContain('Captured event text moves to archive after 30 days.');
  });
});

describe('Connections', () => {
  it('lists each agent’s login once with what uses it, and a key beside it, replaced without ever showing it and removed only once confirmed', async () => {
    const held = secrets(true);
    const { sent } = server(base({
      '/api/settings': () => Response.json({ ...leaves(), quickJobs: { ...HOSTED_QUICK_JOBS, answeredBy: 'provider', provider: 'anthropic', providers: providerChoices('readable') } }),
      '/api/agents': () => Response.json(agentsServer('ended', { now: NOW, logins: [{ masked: 'c…9', usedBy: { entries: [], other: ['Quick jobs'] } }] }).list()),
      '/api/secrets': () => Response.json({ secrets: held.secrets.map((row) => (row.name === 'openai' ? { ...row, configured: true, maskedValue: 'o…1', updatedAt: NOW, updatedBy: ADA } : row)) }),
      '/api/secrets/openai': (init) => (init?.method === 'DELETE' ? Response.json({ reason: 'malformed', detail: 'This key does agent work.' }, { status: 400 }) : Response.json({ name: 'openai', configured: true, readable: true, maskedValue: 's…0', kind: null, updatedAt: NOW, updatedBy: ADA })),
    }));
    mount('/settings/connections');
    const login = await waitFor(() => connection('Team subscription'));
    expect(login.textContent).toContain('Used by Claude Code and quick jobs. Uses a Claude account.');
    expect(login.textContent).toContain('Claude Code’s login has ended.');
    const label = SECRET_SLOTS.find((slot) => slot.name === 'openai')!.label;
    const key = await waitFor(() => connection(`${label} key`));
    expect(key.textContent).toContain('saved by Ada');
    fireEvent.click(within(key).getByRole('button', { name: 'Replace' }));
    fireEvent.change(await screen.findByLabelText(`${label} key`), { target: { value: SECRET } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PUT', path: '/api/secrets/openai', body: { value: SECRET } });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.innerHTML).not.toContain(SECRET);
    fireEvent.click(within(connection(`${label} key`)).getByRole('button', { name: 'Remove' }));
    const dialog = await screen.findByRole('dialog');
    expect(sent).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove key' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ method: 'DELETE', path: '/api/secrets/openai' });
    expect((await within(dialog).findByRole('alert')).textContent).toBe('This key does agent work.');
  });

  it('adds a key by first asking what kind of connection, then whose key, and keeps the dialog open with a refusal', async () => {
    server(base({ '/api/secrets/openrouter': () => Response.json({ error: 'bad_request', reason: 'a key carries no line breaks' }, { status: 400 }) }));
    mount('/settings/connections');
    fireEvent.click(await screen.findByRole('button', { name: 'Add a connection' }));
    const kinds = await screen.findByRole('list', { name: 'Kinds of connection' });
    expect(within(kinds).getAllByRole('button')).toHaveLength(3);
    for (const name of [/^A model key/, /^A launcher that reports activity/, /^An agent that reads one project from outside/]) expect(within(kinds).getByRole('button', { name })).toBeTruthy();
    fireEvent.click(within(kinds).getByRole('button', { name: /^A model key/ }));
    expect(screen.queryByLabelText('Name it after the launcher')).toBeNull();
    await pick('Whose key', 'OpenRouter');
    fireEvent.change(await screen.findByLabelText('OpenRouter key'), { target: { value: 'x\ny' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The server did not accept that. Nothing was changed.');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('shows what a telemetry key reported and how a launcher uses it, shows a new key’s header once, and removes one only once confirmed', async () => {
    let revoked = false;
    const rotated = Promise.withResolvers<Response>();
    const key = { id: 'tk_build', ttlDays: 90, rotatedTo: null, expiresAt: Date.now() + 86400000, label: 'Build launcher', lastUsedAt: NOW, revokedAt: null, usedSpans: 100, spanQuota: 100, dailySpans: 3, clockSkewMs: 120_000, quotaReached: true, cleanupDone: false, undelivered: null as string | null, accepted: 113, rejected: 0 };
    const { sent } = server(base({
      '/api/telemetry/keys': (init) => (init?.method === 'POST'
        ? Response.json({ expiresAt: key.expiresAt, key: 'example-key', headers: 'Authorization=Bearer%20example-key', endpoint: 'https://myco.example' })
        : Response.json({ endpoint: 'https://myco.example', retentionDays: 30, keys: [
          { ...key, revokedAt: revoked ? NOW : null },
          { ...key, label: 'Previous sender', id: 'tk_prior', expiresAt: 1000, rotatedTo: key.id },
          { ...key, label: 'Old sender', id: 'tk_expired', expiresAt: 1 },
          { ...key, label: 'Left sender', id: 'tk_left', undelivered: 'creator_left' }, { ...key, label: 'Idle sender', id: 'tk_idle', undelivered: 'no_project' },
        ] })),
      '/api/telemetry/keys/tk_build/rotate': () => rotated.promise,
      '/api/telemetry/keys/tk_build/revoke': () => { revoked = true; return Response.json({ revoked: true }); },
    }));
    mount('/settings/connections');
    const row = await waitFor(() => connection('Build launcher'));
    expect(row.textContent).toContain(`Expiry ${dateTimeWords(key.expiresAt)}`);
    expect(connection('Previous sender').textContent).toContain(`Rotated ${dateTimeWords(1000)}`);
    expect(connection('Old sender').textContent).toContain('30 days');
    expect(within(connection('Old sender')).getByRole('button', { name: 'Remove' })).toBeTruthy();
    expect(within(connection('Old sender')).getByText('Expired')).toBeTruthy();
    expect(row.textContent).toContain('113 accepted, none rejected in the last day');
    expect(row.textContent).not.toContain('delivers nothing');
    expect(connection('Left sender').textContent).toContain('This key delivers nothing: the person who made it is no longer on this server.');
    expect(connection('Idle sender').textContent).toContain('This key delivers nothing: the person who made it is no longer in any Project.');
    expect(row.textContent).toContain('120 seconds');
    expect(within(row).getByText('Full')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: 'How a launcher uses this key' }));
    expect(row.querySelector('[data-telemetry-usage]')?.textContent).toContain('OTEL_EXPORTER_OTLP_ENDPOINT=https://myco.example');
    fireEvent.click(screen.getByRole('button', { name: 'Add a connection' }));
    fireEvent.click(await screen.findByRole('button', { name: /^A launcher that reports activity/ }));
    expect((screen.getByLabelText(/Lifetime in days/) as HTMLInputElement).value).toBe('365');
    fireEvent.change(screen.getByLabelText('Name it after the launcher'), { target: { value: 'My sender' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create key' }));
    expect((await screen.findByRole('dialog')).textContent).toContain('OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20example-key"');
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(document.body.textContent).not.toContain('example-key'));
    fireEvent.click(within(connection('Build launcher')).getByRole('button', { name: 'Rotate' }));
    expect((await screen.findByRole('dialog')).textContent).toContain('Existing reports keep their normal retention');
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate key' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    rotated.resolve(Response.json({ expiresAt: key.expiresAt, headers: 'Authorization=Bearer%20replacement-key', endpoint: 'https://myco.example' }));
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('Bearer%20replacement-key'));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(document.body.textContent).not.toContain('replacement-key'));
    fireEvent.click(within(connection('Build launcher')).getByRole('button', { name: 'Remove' }));
    expect((await screen.findByRole('dialog')).textContent).toContain('deletes its existing reports');
    fireEvent.click(screen.getByRole('button', { name: 'Remove key' }));
    await waitFor(() => expect(revoked).toBe(true));
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual(['POST /api/telemetry/keys', 'POST /api/telemetry/keys/tk_build/rotate', 'POST /api/telemetry/keys/tk_build/revoke']);
  });
});

describe('Title imported sessions', () => {
  it('says once that it is still counting while titling totals build', () => {
    const words = progressWords({ ...TITLING, building: true, owed: null, remaining: null } as never);
    expect(words.match(/Still counting which sessions wait for a title\./g)).toHaveLength(1);
  });

  it('reads the switch from the titling route, says where titling stands, and writes the switch back', async () => {
    let progress = { ...TITLING, backfillEnabled: false, enabled: false };
    const { sent } = server(base({
      '/api/titling-backfill': (init) => {
        if (init?.method === 'PUT') {
          const enabled = (JSON.parse(String(init.body)) as { enabled: boolean }).enabled;
          progress = { ...progress, backfillEnabled: enabled, enabled, usedToday: 5, inFlight: 5, waiting: { reason: 'ceiling', until: Date.now() + 2 * 3_600_000 } as never };
        }
        return Response.json(progress);
      },
    }));
    mount('/settings/advanced#titling');
    const toggle = await screen.findByRole('switch', { name: 'Title imported sessions' });
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    const words = () => document.querySelector('[data-titling-progress]')!.textContent ?? '';
    expect(words()).toContain('12 imported sessions are waiting for a title. Titling imported sessions is off.');
    fireEvent.click(toggle);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PUT', path: '/api/titling-backfill', body: { enabled: true } });
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Title imported sessions' }).getAttribute('aria-checked')).toBe('true'));
    expect(words()).toContain('Today’s limit of 24 is reached; the next title can start at ');
    expect(words()).toContain('Titles start while the server is in use or idle, at most once every 15 min. Today: 5 of 24 started, 5 in progress, 2 titled, 0 failed.');
    // And back off: the value sent is the switch's new state, each way.
    fireEvent.click(screen.getByRole('switch', { name: 'Title imported sessions' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ method: 'PUT', path: '/api/titling-backfill', body: { enabled: false } });
  });

  it('shows it on where the server has it on', async () => {
    server(base());
    mount('/settings/advanced#titling');
    const toggle = await screen.findByRole('switch', { name: 'Title imported sessions' });
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  });

  it('says when titling cannot be read and reads it again on request, and says when the switch was refused and tries again', async () => {
    let reads = 0;
    let puts = 0;
    const progress = { ...TITLING, backfillEnabled: false, enabled: false, remaining: 3 };
    server(base({
      '/api/titling-backfill': (init) => {
        if (init?.method === 'PUT') { puts++; return puts === 1 ? new Response(null, { status: 503 }) : Response.json({ ...progress, backfillEnabled: true, enabled: true }); }
        reads++;
        return reads === 1 ? new Response(null, { status: 503 }) : Response.json(progress);
      },
    }));
    mount('/settings/advanced#titling');
    expect(await screen.findByText('Couldn’t read where titling stands just now.')).toBeTruthy();
    fireEvent.click(within(document.querySelector('[data-setting="titling-backfill"]') as HTMLElement).getByRole('button', { name: 'Retry' }));
    const toggle = await screen.findByRole('switch', { name: 'Title imported sessions' });
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The server had a problem, and the change may not have been saved. Check before you try again.');
    expect(screen.getByRole('switch', { name: 'Title imported sessions' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Title imported sessions' }).getAttribute('aria-checked')).toBe('true'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(puts).toBe(2);
  });

  it('names a stale titling switch and holds Try again until the settings have been read again', async () => {
    let holding = false;
    let release = (): void => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    server(base({
      '/api/settings': async () => {
        if (holding) await held;
        return Response.json(leaves());
      },
      '/api/titling-backfill': (init) => init?.method === 'PUT'
        ? Response.json({ applied: false, reason: 'conflict', leaf: 'agent.tasks', actual: 2, expected: 1, next: 'read again' }, { status: 409 })
        : Response.json({ ...TITLING, backfillEnabled: false, enabled: false }),
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount('/settings/advanced#titling', client);
    const toggle = await screen.findByRole('switch', { name: 'Title imported sessions' });
    await waitFor(() => expect(client.getQueryData(['settings'])).toBeDefined());
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('This changed since the page read it.');
    const again = () => within(screen.getByRole('alert')).getByRole('button', { name: 'Try again' }) as HTMLButtonElement;
    await waitFor(() => expect(again().disabled).toBe(false));
    holding = true;
    void client.invalidateQueries({ queryKey: ['settings'] });
    await waitFor(() => expect(again().disabled).toBe(true));
    release();
    await waitFor(() => expect(again().disabled).toBe(false));
  });

  it('words titling in every state, and its schedule', () => {
    const base = { scheduledTasksEnabled: true, backfillEnabled: true, runsPerDay: 24, intervalSeconds: 900, directCallsPerMinute: null, runIn: ['active', 'idle'], overlap: 'queue' as const, enabled: true, building: false, remaining: 0, owed: 0, usedToday: 3, inFlight: 1, completedToday: 2, failedToday: 0, waiting: null };
    expect(progressWords(base)).toBe('No session that ended here is waiting for a title. No imported session is waiting for a title. Titles start while the server is in use or idle, at most once every 15 min. Today: 3 of 24 started, 1 in progress, 2 titled, 0 failed.');
    expect(progressWords({ ...base, owed: 4, remaining: 1, runsPerDay: null, runIn: ['idle'], intervalSeconds: 0, directCallsPerMinute: 10 })).toBe('4 sessions that ended here are waiting for a title; they are titled on their own. 1 imported session is waiting for a title. Titles start while the server is idle, at most 10 a minute. Today: 3 started, 1 in progress, 2 titled, 0 failed.');
    expect(progressWords({ ...base, scheduledTasksEnabled: false, enabled: false, owed: 1 })).toBe('1 session that ended here is waiting for a title; they are titled on their own within the daily limit. No imported session is waiting for a title. Titling them is on, but runs only while “Work without being asked” is on. Titles start while the server is in use or idle, at most once every 15 min. Today: 3 of 24 started, 1 in progress, 2 titled, 0 failed.');
    expect(progressWords({ ...base, backfillEnabled: false, enabled: false, remaining: 2 })).toContain('2 imported sessions are waiting for a title. Titling imported sessions is off.');
    expect(policyWords({ runIn: ['active', 'idle', 'sleep'], intervalSeconds: 3600, directCallsPerMinute: null })).toBe('Titles start while the server is in use, idle or asleep, at most once every 60 min.');
    expect(policyWords({ runIn: [], intervalSeconds: 10, directCallsPerMinute: null })).toBe('Titles start in no state of the server, at most once every 1 min.');
  });

  it('says what holds the next title while sessions wait for one, and when it can start', () => {
    const now = 1_800_000_000_000;
    const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const later = now + 150 * 60_000;
    expect(liftsAt(later, now)).toBe(`at ${clock(later)} (in 3h)`);
    expect(liftsAt(null, now)).toBe('soon');
    expect(liftsAt(now, now)).toBe('soon');
    expect(liftsAt(now - 60_000, now)).toBe('soon');
    expect(waitingWords({ runsPerDay: 24, waiting: null }, now)).toBe('');
    expect(waitingWords({ runsPerDay: 24, waiting: { reason: 'ceiling', until: later } }, now)).toBe(`Today’s limit of 24 is reached; the next title can start at ${clock(later)} (in 3h).`);
    expect(waitingWords({ runsPerDay: 0, waiting: { reason: 'ceiling', until: null } }, now)).toBe('The daily limit is 0, so nothing is titled until it is raised under Task overrides.');
    expect(waitingWords({ runsPerDay: 36, waiting: { reason: 'reserved', until: later } }, now)).toBe(`The rest of today’s limit of 36 is kept for sessions that ended, went quiet or went on today; older sessions can start at ${clock(later)} (in 3h).`);
    expect(waitingWords({ runsPerDay: 24, waiting: { reason: 'overlap', until: null } }, now)).toBe('Waiting for the title in progress to finish.');
    expect(waitingWords({ runsPerDay: 24, waiting: { reason: 'interval', until: now + 12 * 60_000 } }, now)).toBe(`The next titles can start at ${clock(now + 12 * 60_000)} (in 12m).`);
    expect(waitingWords({ runsPerDay: 24, waiting: { reason: 'interval', until: now - 1 } }, now)).toBe('The next titles can start soon.');
  });
});

describe('GitHub on Repositories', () => {
  it('carries the App setup as a live checklist, approves another account, connects Projects by their remotes as the page opens and on the return from GitHub, and says set up only once a Project reads one', async () => {
    let state: unknown = SETUP;
    const { sent } = server(base({ '/api/github-app': () => Response.json(state),
      '/api/github-app/installations': () => Response.json({ installations: [], accounts: [{ accountId: 4200, login: 'second-org', type: 'Organization', approvedBy: ADA, approvedAt: NOW }], page: 1, more: false, app: APP }),
      '/api/github-app/accounts': () => Response.json({ account: { accountId: 4200, login: 'second-org' }, connected: [{ projectId: P_X, project: 'Project X', fullName: 'second-org/x', remote: 'github.com/second-org/x-old' }], next: 'proj_m' }),
      '/api/github-app/accounts/4200': () => Response.json({ withdrawn: true }),
      // Two passes: the first answers where the second begins.
      '/api/github-app/connect': (init) => Response.json(JSON.parse(String(init!.body)).after === ''
        ? { connected: [], next: 'proj_m' } : { connected: [{ projectId: P_X, project: 'Project X', fullName: 'goondocks-co/x', remote: 'github.com/goondocks-co/X' }], next: null }) }));
    mount('/settings/repositories');
    await screen.findByText(/^Repository access is not set up yet: 3 of 3 steps remain\. Next: This server holds sign-in for the App but not its private key\.$/);
    const app = document.querySelector('[data-step="app"]') as HTMLElement;
    expect(within(app).getByText(`myco server github-app --target cloudflare --url ${window.location.origin} --private-key-file <downloaded.pem>`)).toBeTruthy();
    expect((document.querySelector('[data-step="installed"]') as HTMLElement).textContent).toContain('Possible once this server holds the App’s key.');
    expect(document.querySelector('[data-step="installed"] a')).toBeNull();
    expect(document.querySelector('[data-connect-by-remote]')).toBeNull();

    state = { ...KEYED, installations: { list: [], more: false } };
    fireEvent.click(within(connection('GitHub')).getByRole('button', { name: 'Test' }));
    await screen.findByText('This server’s App is Myco (app), owned by goondocks-co (an organization).');
    const installed = document.querySelector('[data-step="installed"]') as HTMLElement;
    expect(within(installed).getByText(/all of the account’s, or only the ones you select\. Either works/)).toBeTruthy();
    expect(within(installed).getByRole('link', { name: 'Install the App on goondocks-co' }).getAttribute('href')).toBe('https://github.com/apps/myco-app/installations/new/permissions?target_id=9001');

    state = { ...KEYED, installations: { list: [OTHER], more: false } };
    fireEvent.click(within(connection('GitHub')).getByRole('button', { name: 'Test' }));
    const waiting = await screen.findByText('Installed by an account this server has not approved: second-org (an organization)');
    fireEvent.click(within(waiting.parentElement as HTMLElement).getByRole('button', { name: 'Approve' }));
    // The approval's pass named where the next begins, so the page follows it; a renamed repository shows the name its remote spells.
    await screen.findByText('Approved second-org. Connected Project X to second-org/x (its remote names second-org/x-old), Project X to goondocks-co/x.');
    expect(sent.filter((request) => request.path === '/api/github-app/accounts').map(({ body }) => body)).toEqual([{ installationId: 42 }]);
    expect(sent.filter((request) => request.path === '/api/github-app/connect').at(-1)!.body).toEqual({ after: 'proj_m' });

    state = { ...KEYED, installations: { list: [INSTALLED, { ...OTHER, approved: true }], more: false }, connectedProjects: 1, repository: { project: 'Project X', fullName: 'second-org/x' } };
    fireEvent.click(within(connection('GitHub')).getByRole('button', { name: 'Test' }));
    await waitFor(() => expect(within(connection('GitHub')).getByText('Working')).toBeTruthy());
    expect(connection('GitHub').textContent).toContain('Installed on goondocks-co and second-org.');
    expect(document.querySelector('[data-step]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Accounts it can read for' }));
    const approved = (await screen.findByText('second-org (an organization)', { selector: '[data-approved-accounts] span' })).parentElement as HTMLElement;
    fireEvent.click(within(approved).getByRole('button', { name: 'Remove approval' }));
    await waitFor(() => expect(sent.filter((request) => request.method === 'DELETE').map(({ method, path }) => ({ method, path }))).toEqual([{ method: 'DELETE', path: '/api/github-app/accounts/4200' }]));

    cleanup();
    mount('/settings/repositories?installation=41#github-app');
    const before = sent.filter((request) => request.path === '/api/github-app/connect').length;
    await screen.findByText('Connected Project X to goondocks-co/x.');
    expect(sent.filter((request) => request.path === '/api/github-app/connect').slice(before).map(({ body }) => body)).toEqual([{ after: '' }, { after: 'proj_m' }]);
    expect(screen.queryByRole('button', { name: /by their remotes/ })).toBeNull();
    await waitFor(() => expect(location()).toBe('/settings/repositories#github-app'));
  });

  it('keeps approving and installing open after the first account, says when no remote connects, lists the Projects only an administrator connects, and reads the facts again on every opening', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let state: unknown = { ...KEYED, installations: { list: [INSTALLED, OTHER], more: false } };
    let reads = 0, looked = false;
    const answers = base({ '/api/github-app': () => { reads += 1; return Response.json(state); },
      '/api/github-app/installations': () => Response.json({ installations: [], accounts: [], page: 1, more: false, app: APP }),
      '/api/github-app/connect': () => Response.json({ connected: [], next: null }),
      // Two answers: the first names where the second begins.
      '/api/github-app/remote-projects': (_init, url) => Response.json(url!.searchParams.get('after') === 'github.com/goondocks-co/x'
        ? { next: null, remotes: [{ projectId: P_X, name: 'Project X', remote: 'github.com/goondocks-co/x-mirror', boundBy: null }] }
        : { next: 'github.com/goondocks-co/x', remotes: [{ projectId: P_X, name: 'Project X', remote: 'github.com/goondocks-co/x', boundBy: LIN }] }),
      [`/api/projects/${P_X}/repository/remote`]: () => Response.json({ match: { state: 'readable', remote: 'github.com/goondocks-co/x', installationId: 41, repositoryId: 7,
        fullName: 'goondocks-co/x', defaultBranch: 'main', automatic: false }, repository: { url: 'https://github.com/goondocks-co/x', branch: 'main' } }) });
    const { sent } = server(answers);
    mount('/settings/repositories', client);
    const installed = await waitFor(() => { const step = document.querySelector('[data-step="installed"]') as HTMLElement; expect(step.dataset.state).toBe('done'); return step; });
    expect(within(installed).getByText('Installed by an account this server has not approved: second-org (an organization)')).toBeTruthy();
    expect(within(installed).getByRole('button', { name: 'Approve' })).toBeTruthy();
    expect(within(installed).getByRole('link', { name: 'Install on another account' }).getAttribute('href')).toBe('https://github.com/apps/myco-app/installations/new');
    await screen.findByText('Myco found no repository to connect for Project X. Each project’s Settings → Repository says why.');
    expect(screen.queryByRole('button', { name: /by their remotes/ })).toBeNull();
    const waiting = await waitFor(() => found(`[data-remote-project="${P_X}"]`));
    expect(waiting.textContent).toContain('goondocks-co/x · joined by');
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(waiting.textContent).toContain('goondocks-co/x-mirror · joined before Myco recorded who joined it'));
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(sent.some((request) => request.path.endsWith('/repository/remote'))).toBe(false);
    fireEvent.click(within(waiting).getByRole('button', { name: 'Connect' }));
    await within(waiting).findByText('Connected to goondocks-co/x.');
    expect(sent.filter((request) => request.path.endsWith('/repository/remote')).map(({ method, path }) => ({ method, path }))).toEqual([{ method: 'POST', path: `/api/projects/${P_X}/repository/remote` }]);
    cleanup();
    // With every project connected, a look that found nothing new has nothing to say.
    server({ ...answers, '/api/github-app/connect': () => { looked = true; return Response.json({ connected: [], next: null }); },
      '/api/repositories': () => Response.json({ repositories: [{ projectId: P_X, url: 'https://github.com/goondocks-co/x', branch: 'main' }], cursor: null }) });
    mount('/settings/repositories?installation=41', client);
    await waitFor(() => expect(looked).toBe(true));
    await waitFor(() => expect(screen.queryByText(/^Asking GitHub/)).toBeNull());
    expect(screen.queryByText(/found no repository/)).toBeNull();
    cleanup();
    const read = reads;
    state = { ...SETUP, key: { state: 'unavailable', reason: 'GitHub refused App verification (HTTP 401).' } };
    mount('/settings/repositories', client);
    await screen.findByText('GitHub did not accept this server’s App key: GitHub refused App verification (HTTP 401).');
    expect(reads).toBe(read + 1);
  });

});

describe('Repositories', () => {
  it('lists every live project, most active first, with its repository from every page or Connect, five first, then all', async () => {
    const names = ['myco', 'atlas', 'notes', 'ledger', 'infra', 'blog', 'docs'];
    const projects = names.map((name, index) => ({ projectId: `proj_${name}`, name, createdAt: 0, sessionCount: 0, lastActivityAt: NOW - index * 60_000, archivedAt: null, archivedBy: null }));
    server(base({
      '/api/projects': () => Response.json({ projects: [...projects, { ...projects[0]!, projectId: 'proj_gone', name: 'gone', archivedAt: 1, archivedBy: ADA }] }),
      '/api/repositories': (_init, url) => Response.json(url!.searchParams.get('cursor') === 'proj_myco'
        ? { repositories: [{ projectId: 'proj_notes', url: 'https://github.com/goondocks-co/notes.git', branch: 'main' }, { projectId: 'proj_docs', url: 'https://github.com/goondocks-co/docs', branch: 'trunk' }], cursor: null }
        : { repositories: [{ projectId: 'proj_myco', url: 'https://github.com/goondocks-co/myco.git', branch: 'main' }], cursor: 'proj_myco' }),
    }));
    mount('/settings/repositories');
    const list = await screen.findByRole('group', { name: 'Projects and their repositories' });
    await waitFor(() => expect(list.querySelectorAll('[data-project-repository]')).toHaveLength(5));
    const row = (name: string) => within(list).getByText(name, { exact: true }).closest('[data-project-repository]') as HTMLElement;
    expect([...list.querySelectorAll('[data-project-repository]')].map((element) => element.querySelector('span')?.textContent)).toEqual(names.slice(0, 5));
    expect(row('myco').textContent).toContain('goondocks-co/myco · main');
    expect(row('notes').textContent).toContain('goondocks-co/notes · main');
    expect(row('atlas').textContent).toContain('Not connected');
    expect(within(row('atlas')).getByRole('link', { name: 'Connect' }).getAttribute('href')).toBe('/p/proj_atlas/settings#repository');
    expect(within(row('atlas')).getByRole('link', { name: 'Access keys' }).getAttribute('href')).toBe('/p/proj_atlas/settings#access-keys');
    fireEvent.click(within(list).getByRole('button', { name: 'Show all' }));
    expect(list.querySelectorAll('[data-project-repository]')).toHaveLength(7);
    expect(row('docs').textContent).toContain('goondocks-co/docs · trunk');
    expect(within(list).queryByText('gone')).toBeNull();
    cleanup();
    server(base({ '/api/repositories': () => new Response(null, { status: 500 }) }));
    mount('/settings/repositories');
    await screen.findByRole('alert');
    expect(document.querySelector('[data-project-repository]')).toBeNull();
    cleanup();
    server(base());
    mount('/settings/connections');
    await waitFor(() => expect(within(connection('GitHub')).getByRole('link', { name: 'Repositories' }).getAttribute('href')).toBe('/settings/repositories#github-app'));
    expect(document.querySelector('[data-step]')).toBeNull();
  });
});

const QUEUE = { observedAt: NOW, count: 0, oldestAt: null, reasons: [], nativeNeedsRunner: false };
const runner = (over: Record<string, unknown>) => ({ machineId: null, state: 'enabled', display: 'Online', connected: true, busy: null, lastCompleted: null, lastFailed: null, lastAttempted: null,
  offers: [{ id: 'claude-code', authenticated: true }], ...over });
const STATUS = (budget: Record<string, unknown>) => Response.json({ workers: { available: true, fleet: [] }, budget: { active: true, reason: null, dailyUsd: 30, automaticUsd: 4, manualUsd: 0.56, liveUsd: 0, unconfirmed: null, heldHeads: [], pricedExposure: null, state: 'ready', ...budget } });

describe('When it works, how much, and where', () => {
  it('switches automatic work, sets the budget, says who changed each and what counts against it, and lists every runner with its latest run and what it does now', async () => {
    const run = (task: string, ago: number) => ({ runId: `run_${task}`, task, at: NOW - ago, projectId: P_X, projectName: 'Project X', status: 'x' });
    const { sent } = server(base({
      '/api/settings': () => Response.json(leaves({ 'agent.scheduled_tasks_enabled': { value: true, updatedBy: ADA, updatedAt: NOW }, 'agent.budget.daily_usd': { value: 30, updatedBy: ADA, updatedAt: NOW } })),
      '/api/settings/agent.scheduled_tasks_enabled': () => Response.json({ applied: true }),
      '/api/settings/agent.budget.daily_usd': () => Response.json({ applied: true }),
      '/api/status': () => STATUS({}),
      '/api/agents': () => Response.json(agentsServer('working', { now: NOW, runners: [{ id: 'rn_mini', name: 'homelab-mini' }, { id: 'rn_win', name: 'win-box', connected: false }] }).list()),
      '/api/runners': (_init, url) => Response.json(url!.searchParams.get('cursor') === null
        ? { observedAt: NOW, queue: QUEUE, totals: { active: 2 }, cursor: 'page_2',
          runners: [runner({ id: 'rn_mini', name: 'homelab-mini', capabilities: CURRENT_CAPABILITIES, lastCompleted: run('canopy-map', 13 * 3_600_000) })] }
        : { observedAt: NOW, queue: QUEUE, cursor: null, runners: [runner({ id: 'rn_win', name: 'win-box', display: 'Not ready', readiness: { state: 'incompatible', code: 'incompatible', reason: '', observedAt: NOW },
          lastFailed: run('extract-curate', 2 * 3_600_000), lastAttempted: run('extract-curate', 2 * 3_600_000), connected: false, capabilities: [] })] }),
    }));
    mount('/settings');
    const own = await screen.findByRole('switch', { name: 'Work without being asked' });
    expect(own.getAttribute('aria-checked')).toBe('true');
    expect(statusOf('agent.scheduled_tasks_enabled')).toMatch(/^Changed by you on /);
    await waitFor(() => expect(statusOf('agent.budget.daily_usd')).toContain('$4.56 counts against it now: what was spent in the last 24 hours, plus estimates for runs still going or not yet priced'));
    const budget = screen.getByLabelText('Daily budget in dollars') as HTMLInputElement;
    expect(budget.value).toBe('30');
    fireEvent.change(budget, { target: { value: '25' } });
    fireEvent.blur(budget);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PUT', path: '/api/settings/agent.budget.daily_usd', body: { value: 25 } });
    fireEvent.click(screen.getByRole('button', { name: 'Use default ($20)' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ method: 'DELETE', path: '/api/settings/agent.budget.daily_usd' });
    fireEvent.click(own);
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]).toMatchObject({ method: 'PUT', path: '/api/settings/agent.scheduled_tasks_enabled', body: { value: false } });
    const mini = await waitFor(() => found('[data-runner-row="rn_mini"]'));
    await waitFor(() => expect(mini.textContent).toContain('Ready. Claude Code takes the next job.'));
    expect(mini.textContent).toContain('Uses the list above');
    expect(mini.textContent).toContain('Last run: Update the code map · 13 h ago');
    expect(within(mini).getByRole('link', { name: 'Manage homelab-mini' }).getAttribute('href')).toBe('/settings/people/runners/rn_mini');
    expect(document.querySelector('[data-runner-row="rn_win"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Show more/ }));
    const win = await waitFor(() => found('[data-runner-row="rn_win"]'));
    expect(win.textContent).toContain('Last run: Learn from sessions · failed 2 h ago');
    expect(win.textContent).toContain('Not ready. Newer than this server; it takes no work until the server is updated.');
    expect(win.textContent).toContain('Needs an update');
    fireEvent.click(screen.getByRole('button', { name: 'Add a runner' }));
    expect(found('[data-add-runner]').textContent).toContain(`myco runner register ${window.location.origin}`);
  });

  it('saves a typed budget against the revision it was read at, so a newer change by someone else refuses it', async () => {
    let revision = '5';
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { sent } = server(base({
      '/api/settings': () => Response.json(leaves({ 'agent.budget.daily_usd': { value: revision === '5' ? 30 : 40, revision, updatedBy: ADA, updatedAt: NOW } })),
      '/api/settings/agent.budget.daily_usd': () => Response.json({ applied: false, reason: 'conflict', leaf: 'agent.budget.daily_usd', revision: 6 }, { status: 409 }),
      '/api/status': () => STATUS({}),
    }));
    mount('/settings', client);
    const budget = await screen.findByLabelText('Daily budget in dollars') as HTMLInputElement;
    fireEvent.change(budget, { target: { value: '25' } });
    revision = '6';
    await client.refetchQueries({ queryKey: ['settings'] });
    fireEvent.blur(budget);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.headers['if-match']).toBe('5');
    await waitFor(() => expect(statusOf('agent.budget.daily_usd')).toContain('Review the current value'));
    await waitFor(() => expect((screen.getByLabelText('Daily budget in dollars') as HTMLInputElement).value).toBe('40'));
  });

  it('says what it could not read rather than guessing: an unknown switch, a failed status read and a failed runner read', async () => {
    server(base({
      '/api/settings': () => Response.json({ ...leaves(), leaves: leaves().leaves.map((row) => row.leaf === 'agent.scheduled_tasks_enabled' ? { ...row, state: 'unknown', effective: null } : row) }),
      '/api/status': () => new Response(null, { status: 500 }),
      '/api/runners': () => new Response(null, { status: 500 }),
    }));
    mount('/settings');
    await waitFor(() => expect(statusOf('agent.scheduled_tasks_enabled')).toContain('Not known right now'));
    expect(screen.queryByRole('switch', { name: 'Work without being asked' })).toBeNull();
    await waitFor(() => expect(statusOf('agent.budget.daily_usd')).toContain('Couldn’t read what counts against the budget'));
    const runners = screen.getByRole('group', { name: 'Where it runs' });
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    expect(runners.textContent).not.toContain('No machine runs Myco’s work yet');
    cleanup();
    server(base({ '/api/status': () => STATUS({ state: 'building', automaticUsd: null }) }));
    mount('/settings');
    await waitFor(() => expect(statusOf('agent.budget.daily_usd')).toContain('Still measuring what counts against the budget'));
  });
});

describe('People and machines', () => {
  it('lists who can sign in, never Myco, and every machine page by page, each leading to its page, with the former ones folded', async () => {
    const machine = { machineId: 'm_ada', name: 'ada-mbp', live: true, canStop: true, stopReason: null, member: { id: ADA, label: 'Ada', revoked: false }, claimedAt: 0, credentialCount: 1,
      liveCredentialCount: 1, bytesWritten: 0, firstSeenAt: 0, standing: 'allowed', stoppedBy: null, lastCaptureAt: NOW - 60_000,
      capture: [{ agent: 'claude-code', lastEventAt: NOW - 60_000, projectId: P_X }, { agent: 'codex', lastEventAt: NOW - 120_000, projectId: P_X }] };
    server(base({
      '/api/members': () => Response.json({ members: MEMBERS.members.map((member) => ({ ...member, effectiveRole: member.id === ADA ? 'owner' : member.role, liveMachines: member.id === ADA ? 1 : 0 })) }),
      '/api/machines': (_init, url) => Response.json(url!.searchParams.get('cursor') === null
        ? { machines: [{ ...machine, machineId: 'm_lin', name: 'lin-pc', member: { id: LIN, label: null, revoked: false } }], cursor: 'page_2' }
        : { machines: [machine, { ...machine, machineId: 'm_old', name: 'old-mac', liveCredentialCount: 0, standing: 'expired' }], cursor: null }),
      '/api/runners': () => Response.json({ observedAt: NOW, queue: QUEUE, cursor: null, runners: [runner({ id: 'rn_ada', name: 'ada-mbp', machineId: 'm_ada', display: 'Offline', connected: false }), runner({ id: 'rn_mini', name: 'homelab-mini' })] }),
    }));
    mount('/settings/people');
    const people = await screen.findByRole('group', { name: 'Who can sign in?' });
    await waitFor(() => expect(people.querySelectorAll('[data-list-row="person"]')).toHaveLength(2));
    expect(people.textContent).toContain('Ada · Owner · you');
    expect(people.textContent).toContain('Signs in with GitHub · 1 machine');
    expect(people.textContent).toContain('No GitHub account connected yet');
    expect(people.textContent).not.toContain('harness');
    const machines = screen.getByRole('group', { name: 'Machines' });
    await waitFor(() => expect(machines.textContent).toContain('lin-pc'));
    expect(machines.textContent).toContain('Runners that are machines of their own are listed once every machine is read.');
    fireEvent.click(within(machines).getByRole('button', { name: /^Show more/ }));
    const row = await waitFor(() => found('#machine-m_ada'));
    expect(row.textContent).toContain('Captures Claude Code, Codex · runs Myco’s work as ada-mbp');
    expect(row.textContent).toContain('Capturing');
    expect(within(row).getByRole('link', { name: 'Manage' }).getAttribute('href')).toBe('/settings/people/machines/m_ada');
    const mini = await waitFor(() => found('#runner-rn_mini'));
    expect(within(mini).getByRole('link', { name: 'Manage' }).getAttribute('href')).toBe('/settings/people/runners/rn_mini');
    expect(machines.querySelector('#runner-rn_ada')).toBeNull();
    expect(within(machines).getByRole('button', { name: 'Former machines (1)' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Advanced › Owner actions' }).getAttribute('href')).toBe('/settings/advanced#owner-actions');
    fireEvent.click(screen.getByRole('button', { name: 'Invite a teammate' }));
    expect(await screen.findByRole('button', { name: 'Create invitation link' })).toBeTruthy();
    expect(rawIdsIn(document.body, ['[data-testid="location"]'])).toEqual([]);
  });

  it('says a failed machine read failed, and that whether a machine runs Myco’s work is unknown when the runners could not be read', async () => {
    server(base({ '/api/machines': () => new Response(null, { status: 500 }) }));
    mount('/settings/people');
    const machines = await screen.findByRole('group', { name: 'Machines' });
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    expect(machines.textContent).not.toContain('No machine can write here now');
    cleanup();
    server(base({
      '/api/machines': () => Response.json({ machines: [{ machineId: 'm_ada', name: 'ada-mbp', live: true, canStop: true, stopReason: null, member: { id: ADA, label: 'Ada', revoked: false }, claimedAt: 0, credentialCount: 1,
        liveCredentialCount: 1, bytesWritten: 0, firstSeenAt: 0, standing: 'allowed', stoppedBy: null, lastCaptureAt: null, capture: [] }], cursor: null }),
      '/api/runners': () => new Response(null, { status: 500 }),
    }));
    mount('/settings/people');
    const row = await waitFor(() => found('[data-list-row="machine"]'));
    await waitFor(() => expect(row.textContent).toContain('whether it runs Myco’s work is unknown'));
    expect(row.textContent).toContain('Has not captured an agent lately');
  });
});

it('shows retired task preferences as metadata outside the task-overrides editor', async () => {
  const historic = { 'title-summary': { provider: 'anthropic', reasoningLevel: 'low' }, 'container-smoke': { model: 'haiku' } };
  server(base({ '/api/settings': () => Response.json(leaves({ 'agent.tasks': { value: historic,
    editableValue: { 'title-summary': { reasoningLevel: 'low' } },
    retiredValue: { 'title-summary': { provider: 'anthropic' }, 'container-smoke': { model: 'haiku' } } } })) }));
  mount('/settings/models#advanced');
  const editor = await screen.findByRole('textbox', { name: 'Task overrides' });
  expect((editor as HTMLTextAreaElement).value).not.toContain('provider');
  expect((editor as HTMLTextAreaElement).value).not.toContain('container-smoke');
  const taskRow = editor.closest('[data-setting]') as HTMLElement;
  expect(taskRow.querySelector('pre') === null).toBe(true);
  fireEvent.click(within(taskRow).getByRole('button', { name: 'Stored value' }));
  expect(taskRow.querySelector('pre')?.textContent).toContain('container-smoke');
});


it('repairs non-applying task entries separately from clearing all overrides', async () => {
  const historic = { 'cortex-instructions': { schedule: { maxRunsPerDay: 3 } }, 'title-summary': { schedule: { enabled: true, intervalSeconds: 900, maxRunsPerDay: 24 } } };
  let repaired = false;
  const { sent } = server(base({
    '/api/settings': () => Response.json({ ...leaves(), leaves: leaves().leaves.map((row) => row.leaf === 'agent.tasks' ? {
      ...row, configured: true, stored: repaired ? { 'title-summary': historic['title-summary'] } : historic,
      editableValue: repaired ? { 'title-summary': historic['title-summary'] } : historic,
      effective: { 'title-summary': historic['title-summary'] }, repair: repaired ? undefined : 'clean-document', storedApplies: repaired,
      reason: repaired ? null : 'The cortex-instructions task no longer exists.',
    } : row) }),
    '/api/settings/agent.tasks/repair': () => { repaired = true; return Response.json({ applied: true }); },
  }));
  mount('/settings/models#advanced');
  const editor = await screen.findByRole('textbox', { name: 'Task overrides' });
  const row = within(editor.closest('[data-setting]') as HTMLElement);
  expect((editor.closest('[data-setting]') as HTMLElement).querySelector('pre') === null).toBe(true);
  expect(row.getByText('Clearing resets every task override, including imported-session titling.')).toBeTruthy();
  fireEvent.click(row.getByRole('button', { name: 'Effective value' }));
  const effectiveDisplay = (editor.closest('[data-setting]') as HTMLElement).querySelector('pre')!;
  expect(effectiveDisplay.textContent).toContain('title-summary');
  expect(effectiveDisplay.textContent).toContain('"enabled": true');
  expect(effectiveDisplay.textContent).not.toContain('cortex-instructions');
  fireEvent.click(row.getByRole('button', { name: 'Stored value' }));
  expect((editor.closest('[data-setting]') as HTMLElement).textContent).toContain('cortex-instructions');
  fireEvent.click(row.getByRole('button', { name: 'Remove entries that no longer apply' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({ method: 'POST', path: '/api/settings/agent.tasks/repair', body: {} });
  await waitFor(() => expect((editor as HTMLTextAreaElement).value).not.toContain('cortex-instructions'));
  expect((editor as HTMLTextAreaElement).value).toContain('"enabled": true');
  expect(row.getByRole('button', { name: 'Clear the stored value for Task overrides' })).toBeTruthy();
});

it('keeps blank-input placeholders short and the reason in the status sentence', async () => {
  const leaf = 'agent.limits.concurrent_runs';
  const reason = 'No limit applies.';
  server(base({ '/api/settings': () => Response.json({ ...leaves(), leaves: leaves().leaves.map((row) => row.leaf === leaf ? { ...row, effective: null, reason } : row) }) }));
  mount('/settings/advanced#limits');
  await waitFor(() => expect(statusOf(leaf)).toContain(reason));
  expect((screen.getByRole('spinbutton', { name: 'Tasks at once' }) as HTMLInputElement).placeholder).toBe('No limit');
  expect(statusOf(leaf)).toContain('Myco uses no limit (not set).');
  expect(screen.queryByRole('heading', { name: 'Container smoke test' })).toBeNull();
});


it('shows the server task concurrency default and saves an explicit unlimited override separately from reset', async () => {
  const leaf = 'agent.limits.task_concurrent_runs';
  let value: number | null | undefined;
  const { sent } = server(base({
    '/api/settings': () => Response.json(leaves({ [leaf]: { value } })),
    ['/api/settings/' + leaf]: (init) => {
      value = init?.method === 'DELETE' ? undefined : JSON.parse(String(init?.body)).value;
      return Response.json({ applied: true });
    },
  }));
  mount('/settings/advanced#limits');
  const input = await screen.findByRole('spinbutton', { name: 'Runs of one task at once' });
  expect((input as HTMLInputElement).placeholder).toBe('2');
  expect(statusOf(leaf)).toContain('Myco uses 2 (server default).');
  expect(screen.getByText('Across all projects, this many runs of the same task can work at once. Further runs wait until one finishes.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Set no limit for Runs of one task at once' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({ method: 'PUT', path: '/api/settings/' + leaf, body: { value: null } });
  await waitFor(() => expect(statusOf(leaf)).toContain('Myco uses no limit (stored value).'));
  fireEvent.click(screen.getByRole('button', { name: 'Clear the stored value for Runs of one task at once' }));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toMatchObject({ method: 'DELETE', path: '/api/settings/' + leaf });
  await waitFor(() => expect(statusOf(leaf)).toContain('Myco uses 2 (server default).'));
});
