/**
 * Settings: what the server holds for every member, in nine sections, each
 * change written to its own leaf, the provider keys never shown after they are
 * stored, titling imported sessions as a switch, the short lists of people,
 * machines and repositories leading to their pages, and everything else folded
 * under Advanced.
 */
import { agentsServer } from '../helpers/agents-list';
import { dashboardMe } from '../helpers/dashboard-permissions';
import { HYPHA, pluginList, ROUTR } from '../helpers/plugins';
import { hostedStorage } from '../helpers/storage-answer';
import { dateTimeWords } from '@goondocks/myco-shared/time-words';
import { beforeAll, afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { ADVANCED_FOLDS, LEAF_GROUPS } from '../../packages/myco-server/ui/src/features/admin/settings/catalogue';
import { effectiveSettings } from '../../packages/myco-server/src/core/settings-policies';
import { sqliteEnv } from '../myco-server/helpers/fixtures';
import { DEPLOYMENT_LEAVES, RETIRED_LEAVES } from '../../packages/myco-server/src/core/settings';
import { OUTCOME_TASKS, TASK_TIERS, TASK_WORDS, type RetainedTask } from '../../packages/myco-server/src/core/task-catalogue';

const taskName = (task: string): string => TASK_WORDS[task as RetainedTask].name;
import { QUICK_JOBS_PROVIDERS, type EmbeddingSwitchStatus } from '../../packages/myco-shared/src/settings-contract';
import { SECRET_SLOTS } from '../../packages/myco-shared/src/secret-slots';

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
const SETUP = { target: 'cloudflare', origin: null, clientId: 'Iv1.app', key: { state: 'key_absent' }, installations: null, projects: 1, connectedProjects: 0, repository: null, app: null };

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

describe('Settings, in nine sections', () => {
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

  it('sends the read revision, reloads after conflict and displays the current saved value', async () => {
    let current = 'first';
    let revision = '7';
    let reads = 0;
    const { sent } = server(base({
      '/api/settings': () => { reads++; return Response.json(leaves({ 'instructions.template': { value: current, revision } })); },
      '/api/settings/instructions.template': () => {
        return Response.json({ applied: false, reason: 'conflict', leaf: 'instructions.template', revision: 8 }, { status: 409 });
      },
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount('/settings/advanced#cortex', client);
    const field = await screen.findByLabelText('Session-start instructions');
    const row = field.closest('[data-setting]') as HTMLElement;
    fireEvent.change(field, { target: { value: 'my stale draft' } });
    // Someone else saves while this is being typed, and the page reads their change before Save is pressed.
    current = 'saved by another editor'; revision = '8';
    await act(() => client.refetchQueries({ queryKey: ['settings'] }));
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

  it('adds a path the code map leaves out beside the ones already there', async () => {
    const { sent } = server(base({
      '/api/settings': () => Response.json(leaves({ 'cortex.canopy.exclude.patterns': { value: ['fixtures'], updatedBy: ADA, updatedAt: NOW } })),
      '/api/settings/cortex.canopy.exclude.patterns': () => Response.json({ applied: true }),
    }));
    mount('/settings/advanced#code-map');
    const add = await screen.findByLabelText('Add to paths left out');
    fireEvent.change(add, { target: { value: '**/*.generated.ts' } });
    fireEvent.click(within(add.closest('[data-setting]') as HTMLElement).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ body: { value: ['fixtures', '**/*.generated.ts'] } });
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
});

describe('Titles and search', () => {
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
const STATUS = (budget: Record<string, unknown>) => Response.json({ workers: { available: true, fleet: [] }, budget: { active: true, reason: null, dailyUsd: 30, automaticUsd: 4, manualUsd: 0.56, liveUsd: 0, unconfirmed: null, heldHeads: [], pricedExposure: null, state: 'ready', ...budget } });

describe('When it works, how much, and where', () => {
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

describe('Decisions', () => {
  it('sends Right or Wrong for the decision it stands on, with the result picked instead, and takes the answer back', async () => {
    const found = (id: string, title: string, was: number, likely: number) => ({ kind: 'spore', id, title, was, likely });
    let row = { id: '00000000-0000-4000-8000-000000000001', projectId: 'proj_1', at: NOW - 60_000, use: 'search_order', provider: 'jev', model: 'jev-1.16.0', acted: true, about: { spore: null, text: 'outbox lease' }, verdict: null as string | null, pick: null as number | null,
      items: [found('a', 'Raise the limit', 2, 0.91), found('b', 'Check the lease', 0, 0.4), found('c', 'Retry once', 1, 0.1)] };
    const other = { ...row, id: '00000000-0000-4000-8000-000000000002', about: { spore: null, text: 'fixed port' } };
    const { sent } = server(base({
      '/api/decisions': () => Response.json({ decisions: [other, row], before: null, today: [], agreement: [] }),
      [`/api/decisions/${row.id}/answer`]: (init) => { row = { ...row, ...JSON.parse(String(init!.body)) }; return Response.json({ answered: true }); },
    }));
    mount('/settings/decisions');
    const asked = within(await screen.findByRole('group', { name: 'Is the first result right? outbox lease' }));
    fireEvent.click(asked.getByRole('button', { name: 'Wrong' }));
    await screen.findByRole('combobox', { name: /Which one should be first/ });
    await pick('Which one should be first\\?', 'Check the lease');
    await waitFor(() => expect(sent.map(({ body }) => body)).toEqual([{ verdict: 'wrong', pick: null }, { verdict: 'wrong', pick: 1 }]));
    fireEvent.click(asked.getByRole('button', { name: 'Wrong' }));
    await waitFor(() => expect(sent.at(-1)!.body).toEqual({ verdict: null, pick: null }));
    fireEvent.click(asked.getByRole('button', { name: 'Right' }));
    await waitFor(() => expect(sent.at(-1)!.body).toEqual({ verdict: 'right', pick: null }));
  });
});

describe('Plugins', () => {
  it('adds a plugin once its manifest has no fault, edits it under its own name, and removes it only once confirmed', async () => {
    let list = pluginList(HYPHA);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { sent } = server(base({
      '/api/plugins': (init) => {
        if (init?.method !== 'PUT') return Response.json(list);
        const manifest = JSON.parse((JSON.parse(String(init.body)) as { manifest: string }).manifest);
        list = pluginList(...list.plugins.map((plugin) => plugin.manifest).filter(({ id }) => id !== manifest.id), manifest);
        return Response.json({ applied: true, id: manifest.id });
      },
      '/api/plugins/routr': () => { list = pluginList(HYPHA); return Response.json({ applied: true, id: 'routr' }); },
    }));
    mount('/settings/plugins', client);
    await waitFor(() => found('[data-plugin="hypha"]'));
    fireEvent.click(screen.getByRole('button', { name: 'Add a plugin' }));
    const write = (manifest: unknown) => fireEvent.change(screen.getByLabelText('Manifest'), { target: { value: JSON.stringify(manifest) } });
    const faults = () => document.querySelectorAll('[data-plugin-faults] li').length;
    for (const wrong of [HYPHA, { ...ROUTR, id: 'hypha' }, { ...ROUTR, id: 'myco' }, { ...ROUTR, name: '' }]) { write(wrong); expect(faults()).toBeGreaterThan(0); }
    write(ROUTR);
    expect(faults()).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: `Add ${ROUTR.name}` }));
    const row = within(await waitFor(() => found('[data-plugin="routr"]')));
    fireEvent.click(await row.findByRole('button', { name: 'Edit' }));
    write({ ...ROUTR, id: 'router' });
    expect(faults()).toBe(1);
    write({ ...ROUTR, name: 'Router' });
    // Somebody else changed the list since: the edit still names the one it was opened on, which the server then refuses.
    list = { ...list, revision: 7 };
    await act(async () => { await client.invalidateQueries(); });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const saved = within(await waitFor(() => { const named = found('[data-plugin="routr"]'); if (!named.textContent!.includes('Router')) throw new Error('not saved yet'); return named; }));
    fireEvent.click(saved.getByRole('button', { name: 'Remove' }));
    expect(sent).toHaveLength(2);
    fireEvent.click(saved.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(document.querySelector('[data-plugin="routr"]')).toBeNull());
    expect(sent.map(({ method, body }) => [method, (body as { replaces?: string | null } | undefined)?.replaces, (body as { revision?: number } | undefined)?.revision]))
      .toEqual([['PUT', null, 1], ['PUT', 'routr', 2], ['DELETE', undefined, undefined]]);
  });
});
