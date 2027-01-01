/**
 * The shapes the Sessions pages read off the wire: a row of `GET /api/sessions`
 * and the `outcome` and `resume` of `GET /api/projects/{p}/sessions/{s}`.
 *
 * The server's declarations (`read/catalog/sessions.ts`, `read/run-reads.ts`) pull in
 * the server's runtime modules, which this dashboard's build does not carry, so
 * the shapes are declared here and held to the server's by
 * `tests/myco-server/wire-types/sessions.ts`, which the tests typecheck compiles.
 * This file imports only shared types, so that check can read it outside the dashboard.
 */
import type { UnknownWord } from '@goondocks/myco-shared/member-protocol';
import type { SessionDeletionOffer } from '@goondocks/myco-shared/session-deletion';
import type { RelatedSession } from '@goondocks/myco-shared/session-family';
import type { QuickJobsHold } from '@goondocks/myco-shared/settings-contract';

/** The fields the table reads of a session listed across Projects. */
export interface SessionListRow {
  projectId: string;
  sessionId: string;
  agent: string | null;
  branch: string | null;
  startedAt: number | null;
  firstReceivedAt: number;
  lastReceivedAt: number;
  /** The session's last recorded activity: when its newest event happened, bounded by its receipt. */
  lastActiveAt: number;
  endedAt: number | null;
  /** When the session stops being live unless it sends more: the server's idle close past its last receipt. Null when it is not live. */
  liveUntil: number | null;
  memberId: string | null;
  memberLabel: string | null;
  runtimeLabel: string | null;
  title: string | null;
  summary: string | null;
  label: string;
  promptCount: number;
  toolCallCount: number;
}

/** A page of `GET /api/sessions`. */
export interface SessionListPage {
  readonly rows: readonly SessionListRow[];
  readonly cursor: string | null;
}

/** A spore as an outcome lists it: its line, never its body. */
export interface OutcomeSpore {
  id: string;
  observationType: string;
  status: string;
  agentLine: string | null;
  sessionId: string | null;
  createdAt: number;
  /** The run that wrote it, while the Project still holds that run; null for a spore a member or a grant wrote. */
  runId: string | null;
}

/** A run that read a session, wrote from it, or was dispatched on it. */
export interface SessionRun {
  runId: string;
  task: string | null;
  status: string;
  /** What the run came to, as Runs says it; null while it waits or runs, and for one Myco held off. */
  result: 'produced' | 'unchanged' | 'failed' | 'failed_with_output' | 'cancelled' | 'interrupted' | null;
  startedAt: number | null;
  completedAt: number | null;
  /** When the run first read the session; null when the Deployment holds no record of its reading it, which is not the same as its reading nothing. */
  readAt: number | null;
  /** Whether the run's dispatch named this session. */
  target: boolean;
  /** Whether the run wrote this session's title. */
  titled: boolean;
  /** How many spores the run wrote from this session. */
  spores: number;
}

/** What came of one session: the runs that read it or wrote from it, newest first, and the spores written from it. */
export interface SessionOutcome {
  runs: SessionRun[];
  spores: { total: number; items: OutcomeSpore[] };
}

/** How `GET /api/projects/{p}/sessions/{s}` says to resume the session in its agent: the command, and the line to paste, which enters the session's folder first. */
export interface ResumeCommand {
  command: string;
  line: string;
}

/** Observations retain their numeric counters; coverage is an independent fact. */
export interface SessionEvidence {
  toolCalls: number;
  failedTools: number;
  mycoCalls: number;
  turns: number;
  personTurns: number;
  promptEntries: number;
  nestedToolCalls: number;
  scriptCalls: number;
  unplacedToolCalls: number;
  toolsByName: { toolName: string; count: number }[];
  toolEvidenceReady: boolean;
  filesEdited: number;
  observedFilesEdited: number;
  fileEdits: { state: 'count'; count: number } | { state: 'unknown'; observed: number } | { state: 'not_visible' };
  visibility: { nestedToolCalls: 'recorded' | 'not_visible'; toolCalls: 'recorded' | 'not_visible'; failedTools: 'recorded' | 'not_visible'; mycoCalls: 'recorded' | 'not_visible'; filesEdited: 'recorded' | 'observed' | 'not_visible'; commits: 'not_visible' };
  counts: { prompts: number; userPrompts: number; promptEntries: number; toolCalls: number; failedTools: number; mycoCalls: number; toolsUsed: Record<string, number>; toolsWithTurns: string[]; responses: number; plans: number; attachments: number };
}

/** A record's release state as the server presents it on every surface. */
export interface ReleaseStatus {
  state: string;
  confidence: string;
  ref: string | null;
  reason: string | null;
  checkedAt: number;
  latestCheck: { status: string; failure: string | null; finishedAt: number } | null;
}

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
  metrics?: { tools: ToolUsage[]; durationMs?: number | null };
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
  segments: readonly TranscriptSegment[];
  segmentsCursor: string | null;
}

export interface TranscriptResponse {
  /** The session's own transcript. */
  transcript: TranscriptRecord | null;
  /** Every transcript the session holds, the primary first; a subagent adds one beside it. */
  transcripts: readonly TranscriptRecord[];
  segments: readonly TranscriptSegment[];
  cursor: string | null;
}

/** A record of what Myco served the session as a whole; see the Deployment's `read/catalog/children.ts`. */
export interface ContextInjectionRow { key: string; kind: string; createdAt: number; orderedAt: number; delivery: 'unnamed_prompt' | 'not_delivered' | null }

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

export interface SkippedRecords {
  skippedRecords?: (UnknownWord & { owner: string; page: number; position: number })[];
}

export type DocumentPage<T> = { rows: readonly T[]; cursor: string | null } & SkippedRecords;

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
  metrics?: { tools: ToolUsage[]; durationMs: number | null };
  /** The prompt's tool calls in brief: counts by tool, failures, files edited and Myco calls. */
  tools?: ToolSummary;
  context?: { subagents: number };
  answers?: PromptAnswer[];
  cursors?: Record<TurnCollection, string | null>;
}

export type TurnCollection = 'responses' | 'attachments' | 'plans' | 'children' | 'answers';

/** Where a session document holds a record: its generation and its owner's page. */
export interface RecordLocator { generation: number; owner: string; page: number; revision?: string }

/** A file the agent's tools named, and the last turn that did. */
export interface SessionFile {
  path: string;
  calls: number;
  edits: number;
  lastTurn: string | null;
}

export interface SessionFilesPage {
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
