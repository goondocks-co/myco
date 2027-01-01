import type { PlanStatus } from '@goondocks/myco-shared/member-protocol';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QuickJobsHold } from '@goondocks/myco-shared/settings-contract';
import type { SessionFamily } from '@goondocks/myco-shared/session-family';
import { ApiError, fetchJson, fetchText, postJson } from '../lib/api';
import { usePaged } from './use-paged';
import type { DocumentPage, PlanRow, RecordLocator, SessionArtifact, SessionCommits, SessionFilesPage, SessionListPage, SessionListRow, SessionResponse, ToolCallRow, TranscriptRecord, TranscriptResponse, TurnDetail, TurnRow, UntitledReason } from '../features/sessions/wire';
import { live } from '../lib/live';
import { queueChanged } from './use-live';
import { quickJobsHoldText } from '../lib/quick-jobs-hold';
import { retryPages } from './retry-pages';

/** Each untitled reason in the reader's words. */
const UNTITLED_REASON_TEXT: Record<UntitledReason, string> = {
  capture_pending: 'Untitled: the transcript is still being processed',
  capture_unsupported: 'Untitled: Myco does not read this agent’s transcripts',
  capture_stopped: 'Untitled: Myco stopped reading this session’s transcript',
  no_material: 'Untitled: nothing was typed in this session to title',
  in_progress: 'Untitled: a title is being written',
  queued: 'Untitled: its title is in the queue',
  stopped: 'Untitled: Myco stopped trying to title it on its own. An admin can ask again from the session’s menu',
  imported: 'Untitled: imported sessions get a title once titling imported sessions is turned on',
  waiting: 'Untitled: Myco will title it by itself',
};

/** Why an ended session is untitled, with what holds its title back where something does; what holds it is never beside a promise. */
export function untitledWords({ untitled, titleWait, titleHold }: Pick<SessionResponse, 'untitled' | 'titleWait' | 'titleHold'>): string | null {
  if (untitled == null) return null;
  const wait = titleHold == null ? titleWait ?? null : quickJobsHoldText(titleHold);
  if (wait === null) return `${UNTITLED_REASON_TEXT[untitled]}.`;
  return `${untitled === 'waiting' ? 'Untitled for now' : UNTITLED_REASON_TEXT[untitled]}. ${wait}`;
}

export type SessionChild = 'unplaced' | 'unplaced-records' | 'plans' | 'attachments' | 'context-injections';

/** The prefix of an answer no named prompt received, in a session's context records. */
export const SESSION_ANSWER_KIND_PREFIX = 'context:';

/** The origins a prompt can carry on the wire. A person's own prompts are `user`; the rest are what a runtime injected around them. */
export const PROMPT_ORIGINS = ['user', 'system', 'agent_dispatch', 'hook_injected', 'unknown'] as const;
export type PromptOrigin = (typeof PROMPT_ORIGINS)[number];

/** The image types the blob route serves with their stored type; anything else is served as a download and cannot render inline. */
export const RENDERABLE_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

const seg = (value: string) => encodeURIComponent(value);
const project = (projectId: string) => `/api/projects/${seg(projectId)}`;

const RAW_READ_CACHE_VERSION = 71;
export const blobUrl = (projectId: string, key: string) => `${project(projectId)}/blobs/${seg(key)}?raw=${RAW_READ_CACHE_VERSION}`;

export type ProcessedBodyKind = 'prompt' | 'response' | 'plan' | 'tool-input' | 'tool-output' | 'attachment';
/** A body to read: its kind and id, and for a prompt, reply or tool record the session and page that hold it. */
export interface ProcessedBodyRef { kind: ProcessedBodyKind; id: string; at?: RecordLocator & { sessionId: string } }
export const processedBodyUrl = (projectId: string, ref: ProcessedBodyRef) => `${project(projectId)}/processed/${ref.kind}/${seg(ref.id)}${ref.at === undefined ? ''
  : `?${new URLSearchParams({ session: ref.at.sessionId, generation: String(ref.at.generation), owner: ref.at.owner, page: String(ref.at.page), ...(ref.at.revision === undefined ? {} : { revision: ref.at.revision }) })}`}`;

/** What the table asks the list for; each narrows the list on the server. */
export interface SessionListFilters {
  /** One Project, or null for every Project. */
  projectId: string | null;
  /** `open` is a live session: heard from within the server's idle close, with no end recorded. `ended` is every other. */
  state?: 'open' | 'ended';
  /** The sessions live now: open, read from the instant the server's idle close opens. */
  live?: true;
  /** One agent, exactly as the session records it. */
  agent?: string;
  /** A member's label, as the server matches it. */
  member?: string;
  branch?: string;
  /** The sessions active in `[since, until)`: started before `until`, heard from since `since`, and not ended before it. */
  active?: { since: number; until?: number };
}

/** How many sessions one page of the table holds. */
export const SESSION_PAGE = 50;

/** The path of the session list for a set of filters. */
export function sessionListPath(filters: SessionListFilters): string {
  const params = new URLSearchParams({ limit: String(SESSION_PAGE) });
  if (filters.projectId !== null) params.set('project', filters.projectId);
  if (filters.state !== undefined) params.set('state', filters.state);
  if (filters.agent !== undefined && filters.agent !== '') params.set('agent', filters.agent);
  if (filters.member !== undefined && filters.member !== '') params.set('member', filters.member);
  if (filters.branch !== undefined && filters.branch !== '') params.set('branch', filters.branch);
  if (filters.live === true) {
    params.set('state', 'open');
    params.set('window', 'activity');
  } else if (filters.active !== undefined) {
    params.set('window', 'activity');
    params.set('since', String(filters.active.since));
    if (filters.active.until !== undefined) params.set('until', String(filters.active.until));
  }
  return `/api/sessions?${params}`;
}

/** The sessions the table lists, newest start first, a page at a time, read again whenever capture arrives or a run (a title) lands. */
export function useSessionList(filters: SessionListFilters) {
  const path = sessionListPath(filters);
  // Sessions order by a date the parse revises, so one session can reach two pages.
  return usePaged<SessionListRow>(['sessions', filters.projectId ?? 'all', path], path, {
    freshness: { follows: ['sessions', 'runs'] },
    rowKey: (row) => `${row.projectId}/${row.sessionId}`,
  });
}

/** When the first of the live group falls quiet past the server's idle close, so the group is read again then, captured or not. */
export function liveUntil(page: SessionListPage | undefined): number | null {
  const ends = (page?.rows ?? []).flatMap((row) => (row.liveUntil === null ? [] : [row.liveUntil]));
  return ends.length === 0 ? null : Math.min(...ends);
}

/**
 * The sessions live now under the table's filters, as the server judges them,
 * read as one page, and read again whenever capture arrives and when its first
 * session falls quiet.
 */
export function useLiveSessions(filters: Omit<SessionListFilters, 'state' | 'active' | 'live'>, enabled: boolean) {
  const path = sessionListPath({ ...filters, live: true });
  return useQuery({
    queryKey: ['sessions', 'live', filters.projectId ?? 'all', path],
    enabled,
    queryFn: ({ signal }) => fetchJson<SessionListPage>(path, signal),
    ...live<SessionListPage>({ follows: ['sessions'], until: liveUntil }),
  });
}

/** A named turn or its steering parent, resolved without walking prior pages. */
export function useNamedTurn(projectId: string, sessionId: string, promptId: string | null, enabled = true) {
  return useQuery({
    queryKey: ['turns', projectId, sessionId, 'named', promptId],
    enabled: enabled && promptId !== null,
    queryFn: ({ signal }) => fetchJson<{ rows: TurnRow[]; cursor: string | null }>(`${project(projectId)}/sessions/${seg(sessionId)}/turns?origins=${PROMPT_ORIGINS.join(',')}&turn=${seg(promptId!)}`, signal),
    ...live('still'),
  });
}

/** How many turns one page of the conversation's read holds. */
export const TURN_PAGE = 200;

/** A session's turns, newest first; the origins sit in the key so a toggle shows only that list's pages. */
export function useTurns(projectId: string, sessionId: string, origins: readonly PromptOrigin[]) {
  const named = [...origins].sort().join(',');
  return usePaged<TurnRow>(['turns', projectId, sessionId, named], `${project(projectId)}/sessions/${seg(sessionId)}/turns?origins=${encodeURIComponent(named)}&limit=${TURN_PAGE}&order=desc`, { freshness: 'still' });
}

/** What the conversation's outline can list: a person's prompts, the key moments, the turns with failures, or every turn. */
export const TURN_FILTERS = ['you', 'key', 'failed', 'all'] as const;
/** One of those, or the id of a declared tool: the turns that used it. */
export type TurnFilter = (typeof TURN_FILTERS)[number] | (string & {});

export type TurnOrder = 'asc' | 'desc';

const promptRowId = (row: TurnRow) => row.promptId;

/** One page of the outline at a time; `around` opens the pages centred on that turn. */
export function useTurnOutline(projectId: string, sessionId: string, filter: TurnFilter, opts: { order: TurnOrder; around: string | null; enabled?: boolean }) {
  const origins = filter === 'you' ? 'user' : [...PROMPT_ORIGINS].sort().join(',');
  const query = `origins=${encodeURIComponent(origins)}&limit=${TURN_PAGE}&order=${opts.order}${filter === 'you' || filter === 'all' ? '' : `&filter=${filter}`}${opts.around === null ? '' : `&around=${seg(opts.around)}`}`;
  return usePaged<TurnRow>(['turns', projectId, sessionId, filter, opts.order, opts.around], `${project(projectId)}/sessions/${seg(sessionId)}/turns?${query}`, { freshness: 'still', enabled: opts.enabled ?? true, rowKey: promptRowId });
}

export type FileKind = 'edited' | 'read' | 'all';

/** The files a session's tools named, a page at a time. */
export function useSessionFiles(projectId: string, sessionId: string, kind: FileKind) {
  const query = useInfiniteQuery({
    queryKey: ['session-files', projectId, sessionId, kind],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => fetchJson<SessionFilesPage>(`${project(projectId)}/sessions/${seg(sessionId)}/files?kind=${kind}${pageParam === null ? '' : `&cursor=${encodeURIComponent(pageParam)}`}`, signal),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    ...live('still'),
  });
  return {
    rows: query.data?.pages.flatMap((one) => one.files) ?? [],
    capped: query.data?.pages.some((one) => one.capped) ?? false,
    namedInSummaries: query.data?.pages[0]?.namedInSummaries ?? [],
    summaryTurnsRead: query.data?.pages[0]?.summaryTurnsRead ?? null,
    namedCut: query.data?.pages[0]?.namedCut ?? false,
    isPending: query.isPending,
    error: query.error,
    hasMore: query.hasNextPage,
    isFetchingMore: query.isFetchingNextPage,
    more: () => { void query.fetchNextPage({ cancelRefetch: false }); },
    retry: () => retryPages(query),
  };
}

/** One turn's body, read when its card opens. */
export function useTurnDetail(projectId: string, sessionId: string, promptId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['turn', projectId, sessionId, promptId],
    enabled,
    queryFn: ({ signal }) => fetchJson<TurnDetail>(`${project(projectId)}/sessions/${seg(sessionId)}/turns/${seg(promptId)}`, signal),
    ...live('still'),
  });
}

/** One turn's tool calls, read when the reader opens them. */
export function useTurnToolCalls(projectId: string, sessionId: string, promptId: string, enabled: boolean) {
  return usePaged<ToolCallRow, DocumentPage<ToolCallRow>>(['turn-tool-calls', projectId, sessionId, promptId], `${project(projectId)}/sessions/${seg(sessionId)}/turns/${seg(promptId)}/tool-calls?limit=200`, { freshness: 'still', enabled });
}

/** What the server answers when asked to title a session now: a run was started, or why none was; each names an outcome in the reader's words. */
export type TitlingOutcome =
  | 'completed' | 'ceiling' | 'dispatched' | 'already' | 'no_material' | 'harness_unavailable' | 'error' | 'queued' | 'capture_pending' | 'held';

export const TITLING_OUTCOME_TEXT: Record<TitlingOutcome, string> = {
  completed: 'The new title and summary are in',
  ceiling: 'The title and summary couldn’t be written. Wait a minute and ask again.',
  dispatched: 'A new title is being written; it lands within a few minutes',
  queued: 'The new title is waiting for a machine; it starts as one frees up',
  already: 'A title was asked for a moment ago; try again shortly',
  no_material: 'Nothing was typed in this session to title yet',
  capture_pending: 'Capture is incomplete. Check the session transcript before retrying.',
  harness_unavailable: 'Myco has no way to write titles here yet',
  error: 'The title and summary couldn’t be written. Wait a minute and ask again.',
  held: 'Quick jobs are held. See Settings › Titles and search.',
};

/** How long the page keeps watching for a dispatched summary to land: the run's own bound plus the margin its container is held for. */
export const TITLING_WATCH_MS = (300 + 120) * 1000;

export interface TitlingAnswer {
  outcome: TitlingOutcome;
  title?: string;
  summary?: string;
  /** The run that will write the title, on `dispatched`. */
  runId?: string;
  /** Why the chosen quick-jobs provider cannot answer, on `held`. */
  hold?: QuickJobsHold;
}

/** Asks the server to title the session now; on an answer, the session's facts are read again. */
export function useTitleSession(projectId: string, sessionId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => postJson<TitlingAnswer>(`${project(projectId)}/sessions/${seg(sessionId)}/title`),
    onSuccess: () => Promise.all([
      queueChanged(client),
      client.invalidateQueries({ queryKey: ['session', projectId, sessionId] }),
      client.invalidateQueries({ queryKey: ['sessions'] }),
    ]),
  });
}

/** Ends an open session now; on an answer, the session, the session lists and Today are read again. */
export function useEndSession(projectId: string, sessionId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => postJson<{ outcome: 'ended' | 'already_ended' | 'open'; endedAt: number | null }>(`${project(projectId)}/sessions/${seg(sessionId)}/end`),
    onSuccess: () => Promise.all([
      client.invalidateQueries({ queryKey: ['session', projectId, sessionId] }),
      client.invalidateQueries({ queryKey: ['sessions'] }),
      client.invalidateQueries({ queryKey: ['today'] }),
    ]),
  });
}

/** Sets a plan's status as the signed-in member; on an answer, the session's plans, the turn that produced it, the session's counts, the plan's page and the plans board are read again. */
export function useSetPlanStatus(projectId: string, sessionId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ planKey, status }: { planKey: string; status: PlanStatus }) =>
      postJson<{ plan: PlanRow }>(`${project(projectId)}/sessions/${seg(sessionId)}/plans/${seg(planKey)}/status`, { status }),
    onSuccess: () => Promise.all([
      client.invalidateQueries({ queryKey: ['session-children', projectId, sessionId, 'plans'] }),
      client.invalidateQueries({ queryKey: ['turn', projectId, sessionId] }),
      client.invalidateQueries({ queryKey: ['session', projectId, sessionId] }),
      client.invalidateQueries({ queryKey: ['plan', projectId] }),
      client.invalidateQueries({ queryKey: ['plans'] }),
      client.invalidateQueries({ queryKey: ['search'] }),
    ]),
  });
}

/** One session and what came of it, read again whenever capture arrives or a run moves. */
export function useSession(projectId: string, sessionId: string) {
  return useQuery({
    queryKey: ['session', projectId, sessionId],
    queryFn: ({ signal }) => fetchJson<SessionResponse>(`${project(projectId)}/sessions/${seg(sessionId)}`, signal),
    ...live<SessionResponse>({ follows: ['sessions', 'runs'] }),
  });
}

/** A session's records of one kind, a page at a time; `filters` narrows the read where the server takes them, as `status` on plans. */
export function useSessionChildren<T>(projectId: string, sessionId: string, child: SessionChild, filters: Readonly<Record<string, string>> = {}) {
  const params = new URLSearchParams({ limit: '100' });
  for (const [key, value] of Object.entries(filters)) if (value !== '') params.set(key, value);
  const query = params.toString();
  return usePaged<T, DocumentPage<T>>(['session-children', projectId, sessionId, child, query], `${project(projectId)}/sessions/${seg(sessionId)}/${child}?${query}`, { freshness: 'still' });
}

/** The commits the session's member observed at its start and end, and the release check that classified one of them. */
export function useSessionCommits(projectId: string, sessionId: string) {
  return useQuery({
    queryKey: ['session-commits', projectId, sessionId],
    queryFn: ({ signal }) => fetchJson<SessionCommits>(`${project(projectId)}/sessions/${seg(sessionId)}/commits`, signal),
    ...live('still'),
  });
}

/** What the session reported it created, oldest first, a page at a time. */
export function useSessionArtifacts(projectId: string, sessionId: string) {
  return usePaged<SessionArtifact>(['session-artifacts', projectId, sessionId], `${project(projectId)}/sessions/${seg(sessionId)}/artifacts`, { freshness: 'still', rowKey: (row) => row.id });
}

/** Paged transcript files; a session with no visible files yields an empty list. */
export function useTranscript(projectId: string, sessionId: string, enabled = true) {
  const query = useInfiniteQuery({
    enabled,
    queryKey: ['transcript', projectId, sessionId],
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: TranscriptResponse | null) => last?.cursor ?? undefined,
    queryFn: async ({ signal, pageParam }) => {
      try {
        return await fetchJson<TranscriptResponse>(
          `${project(projectId)}/sessions/${seg(sessionId)}/transcript${pageParam === undefined ? '' : '?cursor=' + seg(pageParam)}`,
          signal,
        );
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    ...live('still'),
  });
  return {
    ...query,
    data: query.data === undefined ? undefined : { transcripts: query.data.pages.flatMap((page) => page?.transcripts ?? []) },
  };
}

/** A file's next segment page is fetched only when the reader asks for more pieces. */
export function useTranscriptPieces(projectId: string, sessionId: string, initial: TranscriptRecord) {
  const query = useInfiniteQuery({
    queryKey: [
      'transcript-pieces',
      projectId,
      sessionId,
      initial.transcriptId,
      initial.lastReceivedAt,
      initial.size,
      initial.segmentCount,
      initial.segments,
    ],
    enabled: false,
    initialPageParam: undefined as string | undefined,
    initialData: { pages: [initial], pageParams: [undefined] },
    getNextPageParam: (last: TranscriptRecord) => last.segmentsCursor ?? undefined,
    queryFn: async ({ signal, pageParam }) => {
      const response = await fetchJson<TranscriptResponse>(
        `${project(projectId)}/sessions/${seg(sessionId)}/transcript?transcriptId=${seg(initial.transcriptId)}${pageParam === undefined ? '' : '&segmentCursor=' + seg(pageParam)}`,
        signal,
      );
      const transcript = response.transcripts[0];
      if (transcript === undefined) throw new Error('Transcript is no longer available');
      return transcript;
    },
    ...live('still'),
  });
  return { ...query, segments: query.data.pages.flatMap((page) => page.segments) };
}

/** A processed row's complete field, resolved by its identity rather than its storage hash. */
export function useProcessedText(projectId: string, ref: ProcessedBodyRef, revision: string) {
  return useQuery({
    queryKey: ['processed-text', projectId, ref.kind, ref.id, revision, processedBodyUrl(projectId, ref)],
    queryFn: ({ signal }) => fetchText(processedBodyUrl(projectId, ref), signal),
    ...live('still'),
  });
}

export type { FamilyRelation, FamilySession, FamilyThread, RelatedSession, SessionFamily } from '@goondocks/myco-shared/session-family';

/** A session's family: the chain above it and the direct children of `of` (default the session), a page at a time. */
export function useSessionFamily(projectId: string, sessionId: string, of?: string) {
  const query = useInfiniteQuery({
    queryKey: ['session-family', projectId, sessionId, of ?? null],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams();
      if (of !== undefined) params.set('of', of);
      if (pageParam !== null) params.set('cursor', pageParam);
      const query = params.toString();
      return fetchJson<SessionFamily>(`${project(projectId)}/sessions/${seg(sessionId)}/family${query === '' ? '' : `?${query}`}`, signal);
    },
    getNextPageParam: (last) => last.cursor ?? undefined,
    ...live('still'),
  });
  const pages = query.data?.pages ?? [];
  // A failure with pages already read keeps them: the caller shows them with a line naming what failed.
  const failedOn: 'refresh' | 'more' | null = query.error === null || pages.length === 0 ? null : query.isFetchNextPageError ? 'more' : 'refresh';
  return {
    ...query, family: pages[0], children: pages.flatMap((page) => page.children), failedOn,
    retry: () => retryPages(query),
  };
}

interface SessionInvocation {
  traceId: string; spanId: string; keyId: string; keyLabel: string;
  serviceName: string | null; agentName: string | null;
  startAt: number; endAt: number; matchedBy: 'exact';
}

/** Exact session invocation facts retain their sender times independently of turns. */
export function useSessionInvocations(projectId: string, sessionId: string) {
  const query = useInfiniteQuery({
    queryKey: ['session-invocations', projectId, sessionId],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => fetchJson<{ rows: SessionInvocation[]; nextCursor: string | null }>(
      `${project(projectId)}/sessions/${seg(sessionId)}/invocations${pageParam === null ? '' : `?cursor=${encodeURIComponent(pageParam)}`}`, signal),
    getNextPageParam: last => last.nextCursor ?? undefined,
    ...live('still'),
  });
  return { ...query, rows: query.data?.pages.flatMap(page => page.rows) ?? [] };
}
