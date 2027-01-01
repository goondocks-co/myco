import type { PlanStatus, UnknownWord } from '@goondocks/myco-shared/member-protocol';
import type { ReleaseStatus } from './use-release-provenance';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QuickJobsHold } from '@goondocks/myco-shared/settings-contract';
import type { SessionDeletionOffer } from '@goondocks/myco-shared/session-deletion';
import type { RelatedSession, SessionFamily } from '@goondocks/myco-shared/session-family';
import { ApiError, fetchJson, fetchText, postJson } from '../lib/api';
import { usePaged, type Page } from './use-paged';
import type { SessionEvidence, ResumeCommand, SessionListPage, SessionListRow, SessionOutcome } from '../features/sessions/wire';
import { live } from '../lib/live';
import { queueChanged } from './use-live';
import { quickJobsHoldText } from '../lib/quick-jobs-hold';

export interface SessionRow {
  sessionId: string;
  machineId: string | null;
  createdByTokenId: string;
  firstReceivedAt: number;
  lastReceivedAt: number;
  /** The session's last recorded activity: when its newest event happened, bounded by its receipt. */
  lastActiveAt: number;
  /** Committed document changes after capture was received; absent on older Deployments. */
  publishedRevision?: number;
  replyUnfinished?: boolean;
  agent: string | null;
  branch: string | null;
  startedAt: number | null;
  endedAt: number | null;
  /** When the session stops being live unless it sends more: the server's idle close past its last receipt. Null when it is not live. */
  liveUntil: number | null;
  /** The member whose End session applied the standing end; null for an end the agent or an import applied. */
  endedBy: string | null;
  endedByLabel: string | null;
  originPath: string | null;
  /** The session that started this one, by its own start: a live session its reader may be told of, in whichever Project, or the marker. */
  startedBy: RelatedSession | null;
  /** The session this one continues under a new id, the same way, and the continuation's recorded reason. */
  continues: RelatedSession | null;
  parentReason: string | null;
  memberId: string | null;
  memberLabel: string | null;
  runtimeLabel: string | null;
  runtimeKind: string | null;
  /** Written on the server once the session ended and a model looked at it; null until then. */
  title: string | null;
  summary: string | null;
  titledAt: number | null;
  /** What a list or a header shows: the title, else the opening line of the first prompt, else the agent, else the id. */
  label: string;
}

export type SessionCounts = SessionEvidence['counts'];

/** Why an ended session has no title yet; the server's reason, in its own vocabulary. */
export type UntitledReason = 'capture_pending' | 'capture_unsupported' | 'capture_stopped' | 'no_material' | 'in_progress' | 'queued' | 'stopped' | 'imported' | 'waiting';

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

export interface SessionResponse extends SessionEvidence {
  learningAgedOutAt?: number | null;
  session: SessionRow;
  setAside?: Record<string, number>;
  /** Why the ended session has no title; null when it has one or is still open. */
  untitled?: UntitledReason | null;
  /** What its title waits for, where something holds it; `titleHold` where who answers titles is what can't. */
  titleWait?: string | null;
  titleHold?: QuickJobsHold | null;
  /** What its turns with no summary wait for, where something holds them. */
  summariesWait?: string | null;
  counts: SessionCounts;
  /** How many files the agent's editing tools changed. */
  metrics?: { tools: ToolUsage[]; tokens: number | null; durationMs?: number | null };
  turnContexts?: Record<string, { subagents: number }>;
  /** Whether the session's work is released, or null when it has no release state. */
  release?: ReleaseStatus | null;
  /** What came of the session: the runs that read it or wrote from it, and the spores written from it. */
  outcome: SessionOutcome;
  /** Whether the reader may delete it and what that takes, or that an admin must; null where no part of it is theirs. */
  deletion: SessionDeletionOffer;
  /** How to pick the session up again in its agent: `line` is what to paste, the folder entered first. Null when its agent can't resume it. */
  resume?: ResumeCommand | null;
  projectId: string;
}

export interface PromptRow {
  promptId: string;
  text: string | null;
  envelope?: { name: string; attributes: string } | null;
  blobKey: string | null;
  origin: string;
  promptKind: string | null;
  parentPromptId: string | null;
  threadLabel: string | null;
  createdAt: number;
  orderedAt: number;
}

export interface ToolCallRow {
  nested?: boolean;
  toolCallId: string;
  promptId: string | null;
  toolName: string;
  mycoTool: string | null;
  mycoOp: string | null;
  /** What it did with declared tools, as `<tool>/<action>`. */
  actions?: string[];
  /** Whether it did more than that: its failure may not be theirs. */
  shared?: boolean;
  inputPreview: string | null;
  inputBytes: number | null;
  inputTruncated: boolean;
  inputBlobKey: string | null;
  locator?: RecordLocator;
  outputPreview: string | null;
  outputBlobKey: string | null;
  success: boolean;
  outcome: 'failed' | 'no_result' | 'succeeded';
  errorMessage: string | null;
  durationMs: number | null;
  filesAffected: string | null;
  createdAt: number;
  orderedAt: number;
}

export interface ResponseRow {
  responseId: string;
  promptId: string | null;
  text: string | null;
  blobKey: string | null;
  locator?: RecordLocator;
  createdAt: number;
  orderedAt: number;
}

/** A captured plan. `promptId` names the turn that produced it; `progress` is `checked/total` over its task list or `N/A`; `updatedBy` is the member behind its last status change, null when a capture wrote last. */
export interface PlanRow {
  planKey: string;
  promptId: string | null;
  title: string | null;
  status: string;
  content: string | null;
  blobKey: string | null;
  /** The file or the tag the plan came from, as the capture named it. */
  originPath: string | null;
  /** `checked/total`, `N/A` with no task list, or null while Myco is still counting it. */
  progress: string | null;
  updatedBy: string | null;
  createdAt: number;
  updatedAt: number;
  orderedAt: number;
}

/** A plan as a session's plans tab lists it: its metadata and progress, oldest edit first; its body is on the plan's page. */
export interface SessionPlanRow {
  planKey: string;
  promptId: string | null;
  title: string | null;
  status: string;
  originPath: string | null;
  preview: string | null;
  progress: string | null;
  updatedAt: number;
  orderedAt: number;
}

/** The fields a plan card renders. Every plan surface carries these; the session ordering is the session timeline's alone. */
export type PlanCardRow = Omit<PlanRow, 'orderedAt'>;

export interface AttachmentRow {
  attachmentId: string;
  /** The prompt the attachment accompanies, when the capture named one. */
  promptId: string | null;
  blobKey: string;
  mediaType: string;
  byteSize: number;
  description: string | null;
  createdAt: number;
  orderedAt: number;
}

export interface TranscriptSegment { baseOffset: number; length: number; blobKey: string; createdAt: number }

export interface TranscriptRecord {
  transcriptId: string;
  sessionId: string;
  machineId: string;
  agent: string | null;
  originPath: string | null;
  size: number;
  segmentCount: number;
  firstReceivedAt: number;
  lastReceivedAt: number;
  /** The session's own transcript, or a subagent's beside it. */
  role: string;
  /** How far the server has read it, and what its format could carry. */
  parsedOffset: number;
  parsedAt: number | null;
  fidelity: string | null;
  replyUnfinished?: boolean;
  parseError: string | null;
  parseFailedAt: number | null;
  parseWarning?: { branch: string; offset: number };
  /** The records this transcript's reads set aside, by reason. */
  setAside?: Record<string, number>;
  segments: TranscriptSegment[];
  segmentsCursor: string | null;
}

export interface TranscriptResponse {
  /** The session's own transcript. */
  transcript: TranscriptRecord | null;
  /** Every transcript the session holds, the primary first; a subagent adds one beside it. */
  transcripts: TranscriptRecord[];
  segments: TranscriptSegment[];
  cursor: string | null;
}

export type SessionChild = 'unplaced' | 'unplaced-records' | 'plans' | 'attachments' | 'context-injections';
/** A record of what Myco served the session as a whole; see the Deployment's `read/catalog/children.ts`. */
export interface ContextInjectionRow { key: string; kind: string; createdAt: number; orderedAt: number; delivery: 'unnamed_prompt' | 'not_delivered' | null }

/** The prefix of an answer no named prompt received, in a session's context records. */
export const SESSION_ANSWER_KIND_PREFIX = 'context:';

/** The origins a prompt can carry on the wire. A person's own prompts are `user`; the rest are what a runtime injected around them. */
export const PROMPT_ORIGINS = ['user', 'system', 'agent_dispatch', 'hook_injected', 'unknown'] as const;
export type PromptOrigin = (typeof PROMPT_ORIGINS)[number];

/** One top-level prompt of a session and counts of what followed it; the list the timeline renders collapsed. */
export interface TurnRow {
  promptId: string;
  origin: string;
  promptKind: string | null;
  threadLabel: string | null;
  /** The opening of the inline text; null when the text spilled to a blob. */
  preview: string | null;
  textChars: number | null;
  blobKey: string | null;
  createdAt: number;
  toolCallCount: number;
  responseCount: number;
  childCount: number;
  planCount: number;
  attachmentCount: number;
  /** What the turn's card says happened; null until the turn has a card. */
  headline: string | null;
  signal: TurnSignal | null;
  marks: TurnMarks | null;
  /** Calls that failed or left no result. */
  failedTools: number;
  mycoCalls: number;
  /** How often the turn used each declared tool, by the tool's id. */
  toolsUsed?: Record<string, number>;
  /** Null until this session's document catches up: only `toolCallCount` is known then. */
  toolRollup: ToolRollup | null;
  /** What a turn no person typed was, then its substance, in the server's words; null for a person's turn. */
  lead: string | null;
  /** The plugin whose tool brought the prompt, and who wrote it there; `from` is null for the session's own person. */
  through?: { plugin: string; from: string | null } | null;
}

export type TurnSignal = 'high' | 'low' | 'none';

/** Which parts of the turn's card hold anything. */
export interface TurnMarks {
  decisions: boolean;
  rejected: boolean;
  errors: boolean;
  corrections: boolean;
  openQuestions: boolean;
}

/** A turn's tool calls counted whole, however long the turn. */
export interface ToolRollup {
  /** The top tools by count, then one `other`. */
  tools: Array<{ name: string; count: number }>;
  myco: Array<{ name: string; count: number; failed: number }>;
  /** What was done with declared tools beside calls of Myco's own, as `<tool>/<action>`. */
  actions?: Array<{ name: string; count: number; failed: number }>;
  /** How many calls of each tool the harness names were an action of a declared tool, Myco's own included. */
  told?: Record<string, number>;
  firstError: string | null;
  filesEdited: number;
  lastRecordAt: number | null;
}

export interface TurnPrompt {
  claim?: string | null;
  envelope?: { name: string; attributes: string } | null;
  /** As `TurnRow.through`, with what the message answers. */
  through?: { plugin: string; from: string | null; question?: string } | null;
  promptId: string;
  origin: string;
  promptKind: string | null;
  parentPromptId: string | null;
  threadLabel: string | null;
  text: string | null;
  blobKey: string | null;
  locator?: RecordLocator;
  createdAt: number;
}

export interface TurnChild {
  prompt: TurnPrompt;
  responses: ResponseRow[];
  toolCallCount: number;
  responsesCursor?: string | null;
  body?: TurnDetail;
  childCount?: number;
}

/** One observation Myco added to a prompt. */
export interface InjectedSpore {
  id: string;
  observationType: string;
  preview: string;
}

/** What Myco added to a prompt: the observations it served, and when. */
export interface TurnInjection {
  sporeIds: string[];
  createdAt: number;
  spores: InjectedSpore[];
  planIds?: string[];
  plans?: Array<{ planKey: string; title: string | null }>;
}

interface SkippedRecords {
  skippedRecords?: (UnknownWord & { owner: string; page: number; position: number })[];
}

export type DocumentPage<T> = Page<T> & SkippedRecords;

/** One turn's body; its tool calls are read on their own when opened. */
export interface TurnDetail extends SkippedRecords {
  cardPartial?: boolean;
  /** The turn's card as written, or null until it has one. */
  card: string | null;
  /** All the turn's calls, and how many of them the failures, files and Myco lists cover. */
  toolCounts: { total: number; shown: number };
  prompt: TurnPrompt;
  responses: ResponseRow[];
  attachments: AttachmentRow[];
  /** The plans this turn produced. */
  plans: PlanRow[];
  /** The observations Myco added to this prompt, or null when it added none. */
  injection: TurnInjection | null;
  children: TurnChild[];
  metrics?: { tools: ToolUsage[]; durationMs: number | null; tokens: null };
  /** The prompt's tool calls in brief: counts by tool, failures, files edited and Myco calls. */
  tools?: ToolSummary;
  context?: { subagents: number };
  answers?: PromptAnswer[];
  cursors?: Record<TurnCollection, string | null>;
}

export type TurnCollection = 'responses' | 'attachments' | 'plans' | 'children' | 'answers';

/** The image types the blob route serves with their stored type; anything else is served as a download and cannot render inline. */
export const RENDERABLE_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

const seg = (value: string) => encodeURIComponent(value);
const project = (projectId: string) => `/api/projects/${seg(projectId)}`;

const RAW_READ_CACHE_VERSION = 71;
export const blobUrl = (projectId: string, key: string) => `${project(projectId)}/blobs/${seg(key)}?raw=${RAW_READ_CACHE_VERSION}`;

export type ProcessedBodyKind = 'prompt' | 'response' | 'plan' | 'tool-input' | 'tool-output' | 'attachment';
/** Where a session document holds a record: its generation and its owner's page. */
export interface RecordLocator { generation: number; owner: string; page: number; revision?: string }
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

/** A file the agent's tools named, and the last turn that did. */
export interface SessionFile {
  path: string;
  calls: number;
  edits: number;
  lastTurn: string | null;
}

interface SessionFilesPage {
  files: SessionFile[];
  nextCursor: string | null;
  /** The session named more files than Myco keeps. */
  capped: boolean;
  /** For edited files, when the tools named none: the files the turn summaries name. */
  namedInSummaries?: string[];
  /** Set when the session has more turns than the summary read looked at: how many it looked at. */
  summaryTurnsRead?: number | null;
  /** The summaries named more files than the list carries. */
  namedCut?: boolean;
}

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
    retry: () => { void query.refetch(); },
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

/** Where in a session its member observed a commit. */
export type CapturePoint = 'session_start' | 'turn_end' | 'session_end';

/** Whether tracked files differed from an observed commit: `unreadable` when the member could not tell. */
export type CommitChanges = 'none' | 'uncommitted' | 'unreadable';

/** A commit the session's member observed at its start or its end. */
export interface CommitObservation {
  point: CapturePoint;
  /** The full commit, shown shortened. */
  headSha: string;
  branch: string | null;
  changes: CommitChanges;
  capturedAt: number;
}

/** The session's release state and the observation it was classified from. */
export interface CommitReleaseCheck {
  state: string;
  basisKind: string | null;
  basisRef: string | null;
  releasePrNumber: number | null;
  /** What the check stored as its reason, such as GitHub not finding the commit in the repository it checked. */
  reason?: string | null;
  checkedAt: number;
  /** The observation at `point` when `current`; one since replaced there when not; null when the state recorded none. */
  covers: { point: CapturePoint; current: boolean } | null;
}

export interface SessionCommits {
  range?: { visibility: 'not_visible'; reason: 'member_report_required' };
  /** Start first, then end. */
  observations: CommitObservation[];
  release: CommitReleaseCheck | null;
}

/** The commits the session's member observed at its start and end, and the release check that classified one of them. */
export function useSessionCommits(projectId: string, sessionId: string) {
  return useQuery({
    queryKey: ['session-commits', projectId, sessionId],
    queryFn: ({ signal }) => fetchJson<SessionCommits>(`${project(projectId)}/sessions/${seg(sessionId)}/commits`, signal),
    ...live('still'),
  });
}

/** What a session can report it created. */
export type ArtifactKind = 'pr' | 'issue' | 'tag' | 'release' | 'deploy';

/** One artifact the session reported it created. */
export interface SessionArtifact {
  id: string;
  kind: ArtifactKind;
  /** The artifact's own id: a pull request or issue number, a tag name, a release or deploy id. */
  artifactId: string;
  url: string;
  /** Whether the page links the URL; otherwise it shows as text. */
  linked: boolean;
  reportedAt: number;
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

export interface ToolUsage { toolName: string; count: number }
export interface ToolSummary {
  evidenceReady?: boolean;
  nested?: number;
  scripts?: number;
  /** False when the turn has pages the summary did not read: its counts then cover only the start of the turn. */
  complete: boolean;
  total: number;
  failed: number;
  byTool: ToolUsage[];
  failures: ToolCallRow[];
  /** The files the calls read here edited. */
  files: string[];
  /** How many files those calls named, edited or not. */
  filesNamed: number;
  myco: { tool: string; op: string | null; count: number; failed: number }[];
  /** What was done with every declared tool, Myco's own among them, as `<tool>/<action>`. */
  actions: { name: string; count: number; failed: number }[];
}
export interface PromptAnswer {
  id: string; createdAt: number; outcome: string; contextChars: number;
  parts: Array<{ kind: string; sporeCount?: number; planCount?: number }>;
  skipped: string[]; failures: Array<{ contributor: string; error: string; operation?: string }>;
  selection: Record<string, number>;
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
    retry: () => { void (query.isFetchNextPageError ? query.fetchNextPage({ cancelRefetch: false }) : query.refetch()); },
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
