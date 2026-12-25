import { receiveDecisionState } from '@goondocks/myco-shared/decision-words';
import type { DecisionComparison, SavedDecisions } from '@goondocks/myco-shared/decision-contract';
import { settingsWriteRefusal, type DecisionProvider, type DecisionUse, type DecisionVerdict } from '@goondocks/myco-shared/vocabulary';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, deleteJson, fetchJson, patchJson, postJson, putJson, refusedWords } from '../lib/api';
import type { EmbeddingSwitchEstimate, EmbeddingSwitchStatus, HealthPassedOverList, QuickJobsChoiceBody } from '@goondocks/myco-shared/settings-contract';
import type { ReasoningTier } from '@goondocks/myco-shared/execution-profile';
import type { GitHubAppSetup, RemoteConnection, RemoteMatch } from '@goondocks/myco-shared/github-app-setup';

import type { SecretRow, SettingsAnswer, SecretsAnswer, TitlingBackfillProgress } from '../features/admin/settings/wire';
import type { ApprovedAccountRow, CapabilitiesAnswer, InstallationsAnswer, RepositoryAnswer, RepositoryChoicesAnswer, RepositoryRow } from '../features/admin/project/wire';
import { live, MOVING_MS } from '../lib/live';
import { SERVER_UPDATE_KEY } from './use-server-update';
export type { LeafRow, SecretRow } from '../features/admin/settings/wire';
export type { RepositoryRow } from '../features/admin/project/wire';

/** Whether Settings is in motion: an embedding model switch stands or a changed idle close is moving sessions, so it is read again until that settles. */
export const settingsMoving = (answer: SettingsAnswer | undefined): boolean =>
  answer?.embedding?.switch != null || answer?.leaves.some(row => row.learningDeadlines?.rebuilding === true) === true;

export function useSettings(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: ['settings'],
    enabled: options.enabled,
    queryFn: ({ signal }) => fetchJson<SettingsAnswer>('/api/settings', signal),
    ...live<SettingsAnswer>({ follows: ['updates'], until: (data) => (settingsMoving(data) ? Date.now() + MOVING_MS : null) }),
  });
}

/** A switch operation's answer: the switch as it now stands. */
interface SwitchAnswer { applied: true; switch: EmbeddingSwitchStatus | null }

const SWITCH_KEY = ['embedding-switch'] as const;

/** The switch of the embedding model under way, or null: `GET /api/embedding/switch`, read again while one stands. */
export function useEmbeddingSwitch() {
  return useQuery({
    queryKey: [...SWITCH_KEY],
    queryFn: ({ signal }) => fetchJson<{ switch: EmbeddingSwitchStatus | null }>('/api/embedding/switch', signal).then((answer) => answer.switch),
    ...live<EmbeddingSwitchStatus | null>({ whileMoving: (data) => data != null }),
  });
}

/** The sources search by meaning passes over, each named with why: `GET /api/embedding/passed-over`. */
export function usePassedOver() {
  return useQuery({ queryKey: ['embedding-passed-over'], queryFn: ({ signal }) => fetchJson<HealthPassedOverList>('/api/embedding/passed-over', signal), ...live('still') });
}

export function useSecrets() {
  return useQuery({ queryKey: ['secrets'], queryFn: ({ signal }) => fetchJson<SecretsAnswer>('/api/secrets', signal), ...live('still') });
}

/** Which decision model answers and why: `GET /api/decision-models`, for an admin. */
export function useDecisionModels() {
  return useQuery({ queryKey: ['decision-models'], queryFn: async ({ signal }) => receiveDecisionState(await fetchJson<Parameters<typeof receiveDecisionState>[0]>('/api/decision-models', signal)), ...live('still') });
}

/** The decisions Myco made, newest first, a page at a time: `GET /api/decisions`, for an admin. */
export function useDecisions(use: DecisionUse | null) {
  return useInfiniteQuery({
    queryKey: ['decisions', use],
    queryFn: ({ pageParam, signal }) => {
      const query = new URLSearchParams({ ...(use === null ? {} : { use }), ...(pageParam === null ? {} : { before: pageParam }) });
      return fetchJson<SavedDecisions>(`/api/decisions${query.size === 0 ? '' : `?${query}`}`, signal);
    },
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.before,
    ...live('still'),
  });
}

/** Calls one decision right or wrong, or takes that back: `PUT /api/decisions/{id}/answer`. */
export function useAnswerDecision() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...answer }: { id: string; verdict: DecisionVerdict | null; pick: number | null }) => putJson<{ answered: true }>(`/api/decisions/${encodeURIComponent(id)}/answer`, answer),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['decisions'] }),
  });
}

/** Asks one model every answered decision again, a few at a time, and adds up how it did. */
export function useCompareDecisions() {
  const queries = useQueryClient();
  return useMutation({
    gcTime: 0,
    // Asking costs money and can find a model not answering: both are shown beside the button.
    onSettled: () => queries.invalidateQueries({ queryKey: ['decision-models'] }),
    mutationFn: async (provider: DecisionProvider) => {
      const total = { model: '', asked: 0, right: 0, wasRight: 0, unanswered: null as DecisionComparison['unanswered'] };
      let before: string | null = null;
      do {
        const page: DecisionComparison = await postJson<DecisionComparison>('/api/decisions/compare', { provider, before });
        Object.assign(total, { model: page.model, asked: total.asked + page.asked, right: total.right + page.right, wasRight: total.wasRight + page.wasRight, unanswered: page.unanswered });
        before = page.before;
      } while (before !== null);
      return total;
    },
  });
}

export function useCapabilities(projectId: string, options: { enabled?: boolean } = {}) {
  return useQuery({
    enabled: options.enabled ?? true,
    queryKey: ['capabilities', projectId],
    queryFn: ({ signal }) => fetchJson<CapabilitiesAnswer>(`/api/projects/${encodeURIComponent(projectId)}/capabilities`, signal),
    ...live('still'),
  });
}

export const isSettingsConflict = (error: unknown): error is ApiError => error instanceof ApiError && error.status === 409;

/** What the server said when it refused a settings change, in the person's words. */
export function settingsRefusalText(err: unknown): string {
  if (err instanceof ApiError) {
    const body = err.body as { error?: unknown; reason?: unknown; detail?: unknown } | null;
    if (body?.error === settingsWriteRefusal.key.conflict) return 'This changed since the page read it. Refresh before saving again.';
    if (body?.error === 'github_access' && typeof body.reason === 'string') return body.reason;
    if (body?.error === 'bad_request') return 'The server could not accept that.';
    const reason = body?.reason;
    if (!settingsWriteRefusal.has(reason)) return refusedWords(err);
    switch (reason) {
      case 'not_deployment_tier':
        return 'That setting is not held by the server.';
      case 'malformed':
        return 'The server could not read that value.';
      case 'retired':
        return 'That setting is retired.';
      case 'conflict':
        return 'This changed since the page read it. Review the current value before saving again.';
      case 'revision_required':
        return 'Reload this setting before saving it.';
      case 'invalid_value':
        return typeof body?.detail === 'string' && body.detail !== '' ? `The server refused that value: ${body.detail.replace(/\.$/, '')}.` : 'The server refused that value.';
      case 'unknown_capability':
        return 'The server does not offer that here.';
      case 'unauthorized':
        return refusedWords(err);
    }
  }
  return 'Could not reach the server.';
}

/** What the server itself said when it refused, where it says it in words: a switch of the embedding model, or a key that does agent work. */
export function detailedRefusalText(err: unknown): string {
  if (err instanceof ApiError) {
    const detail = (err.body as { detail?: unknown } | null)?.detail;
    if (typeof detail === 'string' && detail !== '') return `${detail.replace(/\.$/, '')}.`;
  }
  return settingsRefusalText(err);
}

/** One mutation per settings act. A mutation that carries a secret keeps no copy once it has answered. */
/** The other reads one setting's value changes. */
const readsMovedBy = (leaf: string): string[] => leaf.startsWith('decisions.') ? ['decision-models'] : leaf === 'storage.plan' ? ['storage', 'attention', 'setup-progress']
  : leaf.startsWith('server.update.') ? [SERVER_UPDATE_KEY[0]] : [];

export function useSettingsActions() {
  const client = useQueryClient();
  const refresh = (...keys: string[]) => Promise.all(keys.map((k) => client.invalidateQueries({ queryKey: [k] })));
  const revisionFor = (leaf: string, revision?: number) => {
    const current = revision ?? client.getQueryData<SettingsAnswer>(['settings'])?.leaves.find(row => row.leaf === leaf)?.revision;
    if (current === undefined) throw new Error('Read the setting before changing it');
    return { 'if-match': String(current) };
  };
  // A refused change is finished at once; what it was made against is read again beside it.
  const onConflict = (error: unknown, change: unknown) => {
    if (!isSettingsConflict(error)) return;
    const leaf = typeof change === 'object' && change !== null && 'leaf' in change ? String(change.leaf) : '';
    void refresh('settings', 'capabilities', 'titling-backfill', 'tasks', ...readsMovedBy(leaf));
  };
  return {
    setLeaf: useMutation({
      gcTime: 0,
      mutationFn: (v: { leaf: string; value: unknown; revision?: number }) => putJson<{ applied: true }>(`/api/settings/${encodeURIComponent(v.leaf)}`, { value: v.value }, revisionFor(v.leaf, v.revision)),
      // Where titling stands reads the scheduling switch and the task overrides, so it is read again with the settings.
      onError: onConflict,
      onSuccess: (_, { leaf }) => refresh('settings', 'titling-backfill', 'tasks', ...readsMovedBy(leaf)),
    }),
    resetLeaf: useMutation({
      gcTime: 0,
      mutationFn: (v: { leaf: string; revision?: number }) => deleteJson<{ applied: true }>(`/api/settings/${encodeURIComponent(v.leaf)}`, revisionFor(v.leaf, v.revision)),
      onError: onConflict,
      onSuccess: (_, { leaf }) => refresh('settings', 'titling-backfill', 'tasks', ...readsMovedBy(leaf)),
    }),
    /**
     * Chooses who answers quick jobs in one write, against every revision the page read: a bundled provider by its id,
     * or null for this server's own answerer. The address and its model are removed either way.
     */
    chooseQuickJobs: useMutation({
      gcTime: 0,
      // The revisions are the ones the choice was made against, captured with the click, never read again here.
      mutationFn: ({ revisions, ...choice }: QuickJobsChoiceBody & { revisions: Readonly<Record<string, number>> }) =>
        putJson<{ applied: true }>('/api/quick-jobs/answerer', choice, { 'if-match': JSON.stringify(revisions) }),
      onError: onConflict,
      onSuccess: () => refresh('settings', 'titling-backfill', 'tasks'),
    }),
    repairDocument: useMutation({
      gcTime: 0,
      mutationFn: (v: { leaf: string }) => postJson<{ applied: true }>(`/api/settings/${encodeURIComponent(v.leaf)}/repair`, {}, revisionFor(v.leaf)),
      onError: onConflict,
      onSuccess: () => refresh('settings', 'titling-backfill', 'tasks'),
    }),
    setEmbedding: useMutation({
      gcTime: 0,
      mutationFn: ({ revisions, ...choice }: { provider: string; model?: string; endpoint?: string; revisions?: Record<string, number> }) => putJson<{ applied: true }>('/api/embedding', choice, { 'if-match': JSON.stringify(revisions ?? Object.fromEntries(['embedding.provider', 'embedding.model', 'embedding.base_url'].map(leaf => [leaf, Number(revisionFor(leaf)['if-match'])]))) }),
      onError: onConflict,
      onSuccess: () => refresh('settings'),
    }),
    estimateSwitch: useMutation({
      gcTime: 0,
      mutationFn: (v: { provider: string; model: string; endpoint?: string }) =>
        postJson<{ applied: true; estimate: EmbeddingSwitchEstimate }>('/api/embedding/switch/estimate', v).then((answer) => answer.estimate),
    }),
    startSwitch: useMutation({
      gcTime: 0,
      mutationFn: (v: { provider: string; model: string; endpoint?: string }) => postJson<SwitchAnswer>('/api/embedding/switch', { ...v, confirm: true }),
      onError: onConflict,
      onSuccess: () => refresh('settings', SWITCH_KEY[0]),
    }),
    cancelSwitch: useMutation({
      gcTime: 0,
      mutationFn: (v: { id: string }) => deleteJson<SwitchAnswer>(`/api/embedding/switch/${encodeURIComponent(v.id)}`),
      onError: onConflict,
      onSuccess: () => refresh('settings', SWITCH_KEY[0]),
    }),
    resumeSwitch: useMutation({
      gcTime: 0,
      mutationFn: (v: { id: string }) => postJson<SwitchAnswer>(`/api/embedding/switch/${encodeURIComponent(v.id)}/resume`),
      onError: onConflict,
      onSuccess: () => refresh('settings', SWITCH_KEY[0]),
    }),
    setTaskTier: useMutation({
      gcTime: 0,
      mutationFn: (v: { task: string; tier: ReasoningTier | null }) => patchJson<{ applied: true }>('/api/settings/agent.tasks', v, revisionFor('agent.tasks')),
      onError: onConflict,
      onSuccess: () => refresh('settings', 'titling-backfill', 'tasks'),
    }),
    setSecret: useMutation({
      gcTime: 0,
      mutationFn: (v: { name: string; value: string }) => putJson<SecretRow>(`/api/secrets/${encodeURIComponent(v.name)}`, { value: v.value }),
      onError: onConflict,
      // Whether each agent has a usable stored key is read with the runners, and whether a bundled quick-jobs provider
      // has one with the settings.
      onSuccess: () => refresh('secrets', 'runners', 'settings', 'decision-models'),
    }),
    deleteSecret: useMutation({
      gcTime: 0,
      mutationFn: (v: { name: string }) => deleteJson<{ deleted: boolean }>(`/api/secrets/${encodeURIComponent(v.name)}`),
      onError: onConflict,
      onSuccess: () => refresh('secrets', 'runners', 'settings', 'decision-models'),
    }),
    setProjectSetting: useMutation({
      mutationFn: (v: { projectId: string; leaf: string; value: number; revision: number }) =>
        putJson<{ applied: true }>(`/api/settings/${encodeURIComponent(v.leaf)}`, { project_id: v.projectId, value: v.value }, { 'if-match': String(v.revision) }),
      onError: onConflict,
      onSuccess: () => refresh('capabilities', 'tasks'),
    }),
    setCapability: useMutation({
      mutationFn: (v: { projectId: string; capability: string; enabled: boolean; revision: number }) =>
        putJson<{ applied: true }>(`/api/projects/${encodeURIComponent(v.projectId)}/capabilities/${encodeURIComponent(v.capability)}`, { enabled: v.enabled }, { 'if-match': String(v.revision) }),
      onError: onConflict,
      onSuccess: () => refresh('capabilities', 'tasks', 'attention', 'setup-progress'),
    }),
  };
}

export function useRepository(projectId: string) {
  return useQuery({
    queryKey: ['repository', projectId],
    queryFn: ({ signal }) => fetchJson<RepositoryAnswer>(`/api/projects/${encodeURIComponent(projectId)}/repository`, signal),
    ...live('still'),
  });
}

const repositoryPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/repository`;
/** Everything that reads a Project's repository connection, read again once it changes. */
const refreshRepository = (client: ReturnType<typeof useQueryClient>, projectId: string) => Promise.all([
  client.invalidateQueries({ queryKey: ['repository', projectId] }),
  ...['attention', 'setup-progress', 'task-start', 'project-repositories'].map(key => client.invalidateQueries({ queryKey: [key] })),
]);

export function useRepositoryActions(projectId: string) {
  const client = useQueryClient();
  const path = repositoryPath(projectId);
  const refresh = () => refreshRepository(client, projectId);
  return {
    save: useMutation({
      gcTime: 0,
      mutationFn: (input: { installationId: number; repositoryId: number; branch: string; revision: string | null }) =>
        putJson<RepositoryAnswer>(path, input),
      onSuccess: refresh,
    }),
    remove: useMutation({
      mutationFn: (revision: string) => deleteJson(path, {}, { revision }),
      onSuccess: refresh,
    }),
  };
}

const GITHUB_APP_KEY = 'github-app';
const INSTALLATIONS_KEY = [GITHUB_APP_KEY, 'installations'] as const;

/** The live facts behind the GitHub App setup checklist, asked of GitHub when the section opens and when an admin checks again. */
export function useGitHubAppSetup() {
  return useQuery({ queryKey: [GITHUB_APP_KEY, 'setup'], retry: false, queryFn: ({ signal }) => fetchJson<GitHubAppSetup>('/api/github-app', signal), ...live('heavy'), refetchOnMount: 'always' });
}

/** Why a Project with no repository is or is not connected by its remote, asked of GitHub while its settings are open. */
export function useRepositoryRemote(projectId: string, enabled: boolean) {
  return useQuery({ queryKey: [GITHUB_APP_KEY, 'remote', projectId], enabled, retry: false,
    queryFn: ({ signal }) => fetchJson<{ match: RemoteMatch | null }>(`${repositoryPath(projectId)}/remote`, signal), ...live('still') });
}

/** Everything a new repository connection changes. */
const refreshConnections = (client: ReturnType<typeof useQueryClient>) => Promise.all([client.invalidateQueries({ queryKey: [GITHUB_APP_KEY] }), client.invalidateQueries({ queryKey: ['repository'] }),
  ...['attention', 'setup-progress', 'task-start', 'project-repositories'].map(key => client.invalidateQueries({ queryKey: [key] }))]);

/**
 * One pass over the Projects an administrator joined, after `after`, connecting each to the one repository its remotes
 * name as GitHub answers now; `next` starts the following pass.
 */
export function useConnectByRemote() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (after: string) => postJson<{ connected: RemoteConnection[]; next: string | null }>('/api/github-app/connect', { after }),
    onSuccess: (answer) => answer.connected.length === 0 ? undefined : refreshConnections(client),
  });
}

/** A GitHub remote no administrator bound, of an unconnected Project, so only an administrator connects by it. */
export interface RemoteForAdministrator { projectId: string; name: string; remote: string; boundBy: string | null }

/** The remotes Myco connects no Project by, because no administrator joined from them: one bounded answer at a time, read from storage. */
export function useRemoteProjects(enabled: boolean) {
  return useInfiniteQuery({ queryKey: [GITHUB_APP_KEY, 'remote-projects'], enabled, initialPageParam: '',
    queryFn: ({ pageParam, signal }) => fetchJson<{ remotes: RemoteForAdministrator[]; next: string | null }>(
      `/api/github-app/remote-projects${pageParam === '' ? '' : `?after=${encodeURIComponent(pageParam)}`}`, signal),
    getNextPageParam: (last) => last.next ?? undefined, ...live('still') });
}

/** An administrator connects one Project to the one repository its remotes name, as GitHub answers now. */
export function useConnectRemoteProject() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (projectId: string) => postJson<{ match: RemoteMatch; repository: RepositoryRow | null }>(`${repositoryPath(projectId)}/remote`, {}),
    onSuccess: () => refreshConnections(client),
  });
}

/** The App's installations and the accounts approved here, asked of GitHub only when an admin opens or refreshes them. */
export function useGitHubInstallations(enabled: boolean, page = 1) {
  return useQuery({
    queryKey: [...INSTALLATIONS_KEY, 'page', page], enabled, retry: false,
    queryFn: ({ signal }) => fetchJson<InstallationsAnswer>(`/api/github-app/installations?page=${page}`, signal),
    ...live('still'),
  });
}

/** One page of an approved installation's repositories, asked of GitHub when an admin picks the installation. */
export function useInstallationRepositories(installationId: number | null, page: number) {
  return useQuery({
    queryKey: [...INSTALLATIONS_KEY, installationId, page], enabled: installationId !== null, retry: false,
    queryFn: ({ signal }) => fetchJson<RepositoryChoicesAnswer>(`/api/github-app/installations/${installationId}/repositories?page=${page}`, signal),
    ...live('still'),
  });
}

/** Approve the account holding an installation, or withdraw an account's approval; the setup checklist is read again too. */
export function useGitHubAccountActions() {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: [GITHUB_APP_KEY] });
  return {
    approve: useMutation({
      mutationFn: (installationId: number) => postJson<{ account: ApprovedAccountRow; connected: RemoteConnection[]; next: string | null; notConnected?: string }>('/api/github-app/accounts', { installationId }),
      onSuccess: () => Promise.all([refresh(), client.invalidateQueries({ queryKey: ['repository'] }), client.invalidateQueries({ queryKey: ['project-repositories'] })]),
    }),
    withdraw: useMutation({
      mutationFn: (accountId: number) => deleteJson(`/api/github-app/accounts/${accountId}`, {}, {}),
      onSuccess: refresh,
    }),
  };
}

const TITLING_KEY = ['titling-backfill'] as const;

/** Where titling imported sessions stands, and its switch: `GET /api/titling-backfill`. */
export function useTitlingBackfill() {
  return useQuery({ queryKey: [...TITLING_KEY], queryFn: ({ signal }) => fetchJson<TitlingBackfillProgress>('/api/titling-backfill', signal), ...live({ follows: ['runs'] }) });
}

/**
 * Turns titling imported sessions on or off: `PUT /api/titling-backfill`. The
 * answer is where titling then stands, so it replaces the read; the switch is
 * written into the task overrides, so the leaves are read again too.
 */
export function useSetTitlingBackfill() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => {
      const revision = client.getQueryData<SettingsAnswer>(['settings'])?.leaves.find(row => row.leaf === 'agent.tasks')?.revision;
      if (revision === undefined) throw new Error('Read settings before changing titling');
      return putJson<TitlingBackfillProgress>('/api/titling-backfill', { enabled }, { 'if-match': String(revision) });
    },
    onError: () => { for (const key of ['settings', 'titling-backfill']) void client.invalidateQueries({ queryKey: [key] }); },
    onSuccess: (data) => { client.setQueryData([...TITLING_KEY], data); void client.invalidateQueries({ queryKey: ['settings'] }); },
  });
}
