import { CONTEXT_DELIVERED_KIND, PROMPT_IDENTITY_FEATURE, PROMPT_SCHEME_FEATURE } from './prompt-identity.js';

/** Stored and wire values can outlive the vocabulary that wrote them. */
/** A stored or received word outside its closed set: kept as its own text, and never read as a member. */
export type UnknownWord = { kind: 'unknown'; text: string };

export function vocabulary<const T extends string>(...values: T[]) {
  const words: ReadonlySet<string> = new Set(values);
  const has = (text: unknown): text is T => typeof text === 'string' && words.has(text);
  const decode = (text: string): T | UnknownWord => has(text) ? text : { kind: 'unknown', text };
  const select = <const Flags extends Record<T, boolean>>(flags: Flags) => {
    type Selected = { [K in T]: Flags[K] extends true ? K : never }[T];
    const matches = (text: unknown): text is Selected => has(text) && flags[text];
    return Object.assign(matches, { values: Object.freeze(values.filter(matches)) });
  };
  const key = Object.fromEntries(values.map(value => [value, value])) as { readonly [K in T]: K };
  return { key: Object.freeze(key), values: Object.freeze(values), has, decode, select };
}

export const planStatus = vocabulary('active', 'in_progress', 'completed', 'abandoned');
export const currentPlan = planStatus.select({ active: true, in_progress: true, completed: false, abandoned: false });
export const pastPlan = planStatus.select({ active: false, in_progress: false, completed: true, abandoned: true });
export const defaultSearchPlan = planStatus.select({ active: true, in_progress: true, completed: false, abandoned: false });

const PROJECT_ID_CHARACTERS = 'A-Za-z0-9._-';
export const PROJECT_ID_MAX_LENGTH = 64;
const RESERVED_PROJECT_IDS = ['.', '..'];
export const PROJECT_ID_SEGMENT = `[${PROJECT_ID_CHARACTERS}]{1,${PROJECT_ID_MAX_LENGTH}}`;
export const PROJECT_ID_PATTERN = new RegExp(`^${PROJECT_ID_SEGMENT}$`);
export const isProjectId = (id: string): boolean => PROJECT_ID_PATTERN.test(id) && !RESERVED_PROJECT_IDS.includes(id);

export const projectIdGrammar = (column: string): string =>
  `${column} NOT GLOB '*[^${PROJECT_ID_CHARACTERS}]*' AND length(${column}) BETWEEN 1 AND ${PROJECT_ID_MAX_LENGTH} AND ${column} NOT IN ('${RESERVED_PROJECT_IDS.join("', '")}')`;

export const enrollmentCodes = {
  unknown: 'enrollment_unknown', already_used: 'enrollment_used', expired: 'enrollment_expired',
  revoked: 'enrollment_revoked', no_project: 'enrollment_no_project',
} as const;
export const joinRefusal = vocabulary(...Object.values(enrollmentCodes), 'identity_claimed');

/**
 * What a refusal judges: the record itself (its bytes, its shape, its ids, or a row the Deployment already holds under
 * them); the session it belongs to; what the Deployment holds or allows at the moment; the credential presenting it;
 * the member's clock; the server's version; or nothing the code names.
 */
export type RefusalSubject = 'record' | 'session' | 'deployment' | 'credential' | 'clock' | 'server-version' | 'unclassified';

/** What every code a server answers, or an earlier server answered, judges. */
export const REFUSAL_SUBJECT = {
  body_cap: 'record', blob_cap: 'record', plan_cap: 'record', digest_mismatch: 'record', media_type: 'record', blob_length_mismatch: 'record',
  parse: 'record', id_grammar: 'record', invalid_field: 'record', event_id_conflict: 'record', projection_conflict: 'record', identity_mismatch: 'record',
  stale: 'record', spore_erased: 'record', session_tombstoned: 'session',
  project_header: 'deployment', no_project: 'deployment', project_archived: 'deployment', blob_absent: 'deployment', offset_gap: 'deployment', offset_overlap: 'deployment',
  transcript_replaced: 'deployment', import_disabled: 'deployment', content_length: 'deployment', empty_body: 'deployment', unavailable: 'deployment',
  link_requires_admin: 'deployment',
  quota: 'credential', no_machine_identity: 'credential', refresh_too_early: 'credential', lineage_expired: 'credential', non_rotating: 'credential',
  enrollment_unknown: 'credential', enrollment_used: 'credential', enrollment_expired: 'credential', enrollment_revoked: 'credential',
  identity_claimed: 'credential', enrollment_no_project: 'credential', run_scope: 'credential', no_run: 'credential',
  project_mismatch: 'credential', not_admin: 'credential',
  clock_skew: 'clock',
  record_identity_scheme_unsupported: 'server-version',
  unknown_kind: 'server-version', unknown_field: 'server-version', route_retired: 'server-version', field_retired: 'server-version',
  refused: 'unclassified',
} as const satisfies Readonly<Record<string, RefusalSubject>>;

/**
 * Whether a refusal with `code` is final for the bytes it refused: one of the record or its session is repeated for the
 * same bytes whenever they are sent, and any other may be accepted later. A server answers it as `final` beside the
 * code, for a member that does not know the code.
 */
export const refusalFinal = (code: keyof typeof REFUSAL_SUBJECT): boolean => REFUSAL_SUBJECT[code] === 'record' || REFUSAL_SUBJECT[code] === 'session';

/** How long a member can spend a GitHub identity link. */
export const IDENTITY_LINK_TTL_MS = 15 * 60 * 1000;

/** The protocol and project header names used by every member request. */
export const MEMBER_PROTOCOL = 1;
/**
 * The `reasonCode` of the retryable `unavailable` a server answers while its database is at a limit: its maximum size
 * or its full disk, and its daily usage. A 503 without one is any other fault.
 */
export const storeLimit = vocabulary('store_size', 'store_quota');
export type StoreLimit = typeof storeLimit.values[number];
export const PROTOCOL_HEADER = 'x-myco-protocol';
/** The member's clock immediately before sending a request, in epoch milliseconds. */
export const MEMBER_SENT_AT_HEADER = 'x-myco-sent-at';

/**
 * A transcript segment the Deployment holds, as an overlap's answer names it. The whole key of a blob is enough to cite
 * and read it, so the answer carries a prefix: no blob reference takes one, and it still tells the bytes apart.
 */
export interface HeldSegment { baseOffset: number; length: number; digestPrefix: string }
export const heldDigestPrefix = (blobKey: string): string => blobKey.slice(0, 32);
export const PROJECT_HEADER = 'x-myco-project';

function credentialHeaders(token: string, protocol: number): Record<string, string> {
  return { authorization: `Bearer ${token}`, [PROTOCOL_HEADER]: String(protocol) };
}

/** A project-scoped request always declares both its protocol and project. */
export function memberHeaders(credential: { token: string; projectId: string }, protocol: number = MEMBER_PROTOCOL): Record<string, string> {
  return { ...credentialHeaders(credential.token, protocol), [PROJECT_HEADER]: credential.projectId };
}

/** Deployment-scoped requests carry no project header. */
export function deploymentScopedHeaders(credential: { token: string }, protocol: number = MEMBER_PROTOCOL): Record<string, string> {
  return credentialHeaders(credential.token, protocol);
}

/** The grammar a minted event id matches. A session id is opaque and only length-bounded; it has no grammar. */
export const ID_GRAMMAR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The longest an event or session id may be. */
export const MAX_ID_CHARS = 128;

/** Every event kind a member may ship. */
export const MEMBER_KINDS = [
  'session.start', 'session.end', 'prompt', 'tool.use', 'tool.failure', 'response', 'plan', 'attachment',
  'transcript.segment', 'compaction.pre', 'compaction.post', 'subagent.start', 'subagent.stop',
  'stop.failure', 'task.completed', 'notification', 'error',
] as const;

export type MemberKind = (typeof MEMBER_KINDS)[number];

/**
 * What a Deployment says it can take, beyond the kinds every Deployment of this protocol takes. It names them on every
 * answer it gives an authenticated member, in `FEATURES_HEADER`, as a comma-separated list.
 *
 * A member ships a feature's kind only to a Deployment that names the feature. A Deployment that does not know a kind
 * holds the record, and the drain stops there (`unknown_kind`), so shipping one before the Deployment knows it would
 * hold that session's capture. Advertising lets a kind be added without a protocol bump: no member sends it until its
 * Deployment says it can take it, and a Deployment that takes it refuses nothing it took before.
 */
export const FEATURES_HEADER = 'x-myco-features';
/** Repository labels in session.start require this advertised optional field. */
export const PROJECT_NAME_FEATURE = 'project-name';
/** Tool-result reasons travel only to Deployments that admit the optional field. */
export const TOOL_RESULT_REASON_FEATURE = 'tool-result-reason';
export const TOOL_RESULT_REASONS = ['reported', 'no_result', 'pending_limit'] as const;
export type ToolResultReason = (typeof TOOL_RESULT_REASONS)[number];
/** The session that launched a session travels in session.start only to Deployments that admit the optional field. */
export const LAUNCH_PARENT_FEATURE = 'launch-parent';
/** Compact Myco tool results travel only to Deployments that admit the optional field. */
export const MYCO_TOOL_RESULT_FEATURE = 'myco-tool-result';
export const GIT_AT_TURN_END_FEATURE = 'git-at-turn-end';
export const MEMBER_FEATURES = ['turn', GIT_AT_TURN_END_FEATURE, PROJECT_NAME_FEATURE, PROMPT_IDENTITY_FEATURE, PROMPT_SCHEME_FEATURE, TOOL_RESULT_REASON_FEATURE, LAUNCH_PARENT_FEATURE, MYCO_TOOL_RESULT_FEATURE] as const;
export type MemberFeature = (typeof MEMBER_FEATURES)[number];

/** Machine settings revisions are exchanged only by members and Deployments advertising this feature. */
export const MACHINE_SETTINGS_FEATURE = 'machine-settings-contract';
export const MACHINE_SETTINGS_HEADER = 'x-myco-machine-settings';
export const MACHINE_SETTINGS_REVISION_HEADER = 'x-myco-machine-settings-revision';
export const MACHINE_SETTINGS_ORDER_HEADER = 'x-myco-machine-settings-order';
export const MACHINE_SETTINGS_INVALIDATED_HEADER = 'x-myco-machine-settings-invalidated';

/** Update preferences travel with machine settings; only explicit reports confirm their local value. */
export const MACHINE_UPDATE_HEADER = 'x-myco-machine-update-settings';
export const RELEASE_CHANNELS = ['stable', 'beta', 'alpha'] as const;
export type MachineUpdateLeaf = 'update.automatic' | 'update.channel';
export const MACHINE_UPDATE_LEAVES: readonly MachineUpdateLeaf[] = ['update.automatic', 'update.channel'];
export interface MachineUpdateRequest { id: string; value: boolean | string; savedAt?: number }
export type MachineUpdateRequests = Partial<Record<MachineUpdateLeaf, MachineUpdateRequest>>;
export interface MachineUpdateReport { release?: string; order: number; values: Partial<Record<MachineUpdateLeaf, boolean | string>>; requests: MachineUpdateRequests }
export interface MachineSettingsBlock {
  /** The Deployment still holds this revision's confirmed capture values. */
  cacheConfirmed?: true;
  leaves: Record<string, unknown>;
  feature?: typeof MACHINE_SETTINGS_FEATURE;
  revision?: string;
  updateRequests?: MachineUpdateRequests;
  serverNow?: number;
  /** The leaves sign-in asks for that nobody has answered. A Deployment that never names them says nothing of it. */
  unanswered?: string[];
}
export const validMachineUpdateValue = (leaf: MachineUpdateLeaf, value: unknown): value is boolean | string =>
  leaf === 'update.automatic' ? typeof value === 'boolean' : typeof value === 'string' && RELEASE_CHANNELS.includes(value as typeof RELEASE_CHANNELS[number]);

export function machineUpdateRequests(value: unknown): MachineUpdateRequests {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(MACHINE_UPDATE_LEAVES.flatMap(leaf => {
    const request = (value as Record<string, unknown>)[leaf];
    if (typeof request !== 'object' || request === null) return [];
    const { id, value: requested, savedAt } = request as Record<string, unknown>;
    return typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) && validMachineUpdateValue(leaf, requested) ? [[leaf, { id, value: requested, ...(typeof savedAt === 'number' && Number.isSafeInteger(savedAt) && savedAt >= 0 ? { savedAt } : {}) }]] : [];
  }));
}

/** A machine revision binds its stored counter to the SHA-256 of the resolved leaves. */
export function parseMachineSettingsRevision(value: unknown): { counter: number; fingerprint: string } | null {
  if (typeof value !== 'string') return null;
  const match = /^m(0|[1-9][0-9]*)-([a-f0-9]{64})$/.exec(value);
  if (match === null || !Number.isSafeInteger(Number(match[1]))) return null;
  return { counter: Number(match[1]), fingerprint: match[2]! };
}

export function isMachineSettingsRevision(value: unknown): value is string {
  return parseMachineSettingsRevision(value) !== null;
}


/** The longest folder name a machine sends, for a repository or for a folder around it. */
export const REPOSITORY_LABEL_MAX = 128;

/** The settings this machine's hooks consume, with their common defaults and bounds. A leaf `asked` at sign-in keeps an answer equal to its default as an answer. */
export const MACHINE_SETTING_SPECS = {
  'capture.plan_dirs': { type: 'path-list', maxItems: 16, maxChars: 256, default: [] as string[] },
  'capture.prompt_file_roots': { type: 'path-list', maxItems: 16, maxChars: 256, folders: 'prompt-files', default: [] as string[] },
  'capture.auto_join_roots': { type: 'path-list', maxItems: 16, maxChars: 256, folders: 'capture', default: [] as string[], asked: true },
  'capture.connect_roots': { type: 'root-map', maxItems: 256, default: {} as Record<string, string>, serverWritten: true },
  /**
   * Folders whose repositories this machine never asks about: one that does not join on its own is neither listed in
   * "Needs you" nor named to an agent, inside a captured folder too. There, one that can join still does.
   */
  'capture.quiet_roots': { type: 'path-list', maxItems: 16, maxChars: 256, folders: 'capture', default: [] as string[] },
  /**
   * The repositories dismissed from "Needs you", by key, each with its folder name so its member can find it to ask
   * again: the Deployment no longer lists them, whatever the machine reports.
   */
  'capture.dismissed_roots': { type: 'root-labels', maxItems: 1024, maxChars: REPOSITORY_LABEL_MAX, default: {} as Record<string, string>, serverWritten: true },
  /** Folders chosen in "Needs you" as never to be asked about, by the key the machine gave each, with its name and that of the folder around it: they count as `capture.quiet_roots` do. */
  'capture.quiet_folders': { type: 'root-labels', maxItems: 256, maxChars: REPOSITORY_LABEL_MAX, default: {} as Record<string, string>, serverWritten: true },
} as const;
export type MachineSettingLeaf = keyof typeof MACHINE_SETTING_SPECS;

/** Why `label` is not a repository's folder name of at most `maxChars`, or null when it is one. */
export function repositoryLabelRefusal(label: unknown, maxChars: number): string | null {
  if (typeof label !== 'string' || label.trim() === '') return 'expected the repository\'s folder name';
  if (label.length > maxChars) return `expected a folder name of at most ${maxChars} characters`;
  return /[\p{Cc}/\\]/u.test(label) ? 'expected a folder name, not a path' : null;
}

/** A folder around a repository: its key, made as a repository's own is, and its name, never its path. */
export interface EnclosingFolder { key: string; name: string }
/** The most folders a machine names around one repository, nearest first. */
export const ENCLOSING_FOLDERS_MAX = 3;

/** Why `value` is not the list of folders around a repository, or null when it is one. */
export function enclosingFoldersRefusal(value: unknown): string | null {
  if (!Array.isArray(value)) return 'expected a list of folders';
  if (value.length > ENCLOSING_FOLDERS_MAX) return `expected at most ${ENCLOSING_FOLDERS_MAX} folders, got ${value.length}`;
  for (const folder of value as unknown[]) {
    const { key, name } = (typeof folder === 'object' && folder !== null ? folder : {}) as Partial<EnclosingFolder>;
    if (typeof key !== 'string' || !ROOT_KEY_PATTERN.test(key)) return 'expected each folder by its key';
    const refusal = repositoryLabelRefusal(name, REPOSITORY_LABEL_MAX);
    if (refusal !== null) return refusal;
  }
  return null;
}

/** The machine leaf that holds the repositories dismissed from "Needs you". */
export const DISMISSED_ROOTS_LEAF = 'capture.dismissed_roots';
/** The machine leaf that holds the folders chosen in "Needs you" as never to be asked about. */
export const QUIET_FOLDERS_LEAF = 'capture.quiet_folders';

/** What a hook can use from a stored machine setting; rejected entries remain stored on the Deployment. */
export function resolveMachineSetting(leaf: MachineSettingLeaf, value: unknown): { effective: unknown; refusal: string | null } {
  const spec = MACHINE_SETTING_SPECS[leaf];
  if (spec.type === 'root-map') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return { effective: spec.default, refusal: 'Expected a map of repositories to projects.' };
    const entries = Object.entries(value);
    const valid = entries.filter(([key, project]) => ROOT_KEY_PATTERN.test(key) && typeof project === 'string' && (project === '' || PROJECT_ID_PATTERN.test(project)));
    return { effective: Object.fromEntries(valid.slice(0, spec.maxItems)), refusal: valid.length !== entries.length || entries.length > spec.maxItems ? 'Some stored repository connections cannot be used.' : null };
  }
  if (spec.type === 'root-labels') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return { effective: spec.default, refusal: 'Expected a map of repositories to their folder names.' };
    const entries = Object.entries(value);
    const valid = entries.filter(([key, label]) => ROOT_KEY_PATTERN.test(key) && repositoryLabelRefusal(label, spec.maxChars) === null);
    return { effective: Object.fromEntries(valid.slice(0, spec.maxItems)), refusal: valid.length !== entries.length || entries.length > spec.maxItems ? 'Some stored repositories cannot be used.' : null };
  }
  if (!Array.isArray(value)) return { effective: spec.default, refusal: 'Expected a list of folders.' };
  const rule = folderRule('folders' in spec ? spec.folders : undefined);
  const valid = [...new Set(value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '' && entry.length <= spec.maxChars && !/[\u0000-\u001F\u007F]/.test(entry) && rule(entry) === null))].slice(0, spec.maxItems);
  return { effective: valid, refusal: valid.length !== value.length ? 'Some stored folders cannot be used.' : null };
}

/**
 * A session's turn, as the member observed it: `start` when the person's prompt is taken, `end` when the turn-end hook
 * fires. The event's `createdAt` is the instant, on the member's clock, so a turn end shipped late still closes the turn
 * it ended, not the one open when it arrived.
 */
export const TURN_KIND = 'turn';

/** The event kinds enabled by features that introduce a kind. */
export const FEATURE_KINDS = { turn: TURN_KIND, [PROMPT_IDENTITY_FEATURE]: CONTEXT_DELIVERED_KIND } as const satisfies Readonly<Partial<Record<MemberFeature, string>>>;
export type FeatureKind = (typeof FEATURE_KINDS)[keyof typeof FEATURE_KINDS];

/** Every kind a member's envelope may name: one it ships to any Deployment, or one a Deployment advertises. */
export type WireKind = MemberKind | FeatureKind;
export const TURN_PHASES = ['start', 'end'] as const;
export type TurnPhase = (typeof TURN_PHASES)[number];

/** The features a Deployment's answer names; an absent or empty header names none, and an unknown name is ignored. */
export function featuresNamed(header: string | null | undefined): MemberFeature[] {
  if (!header) return [];
  return MEMBER_FEATURES.filter((feature) => featureAdvertised(header, feature));
}

/** Whether a Deployment advertises a capability in its authenticated response header. */
export const featureAdvertised = (header: string | null | undefined, feature: string): boolean =>
  header?.split(',').some((name) => name.trim() === feature) === true;

/** Whether a value names an event kind a member ships. */
export const isMemberKind = (value: unknown): value is MemberKind =>
  typeof value === 'string' && (MEMBER_KINDS as readonly string[]).includes(value);

/**
 * The values a record's enum fields may carry: what a member emits and what a
 * Deployment admits, from one list. A Deployment refuses any other value as
 * `invalid_field`, which a member treats as final for the record, so widening
 * one ships as a member protocol bump.
 */
export const PROMPT_ORIGINS = ['user', 'system', 'agent_dispatch', 'hook_injected', 'unknown'] as const;
export type WirePromptOrigin = (typeof PROMPT_ORIGINS)[number];

export const PLAN_STATUSES = planStatus.values;

/**
 * The producer a Myco 1.4 vault import names on every event it sends. A prompt
 * a Deployment holds from this producer is a session whose content came from a
 * vault rather than a transcript, which the import plan never admits a
 * transcript for.
 */
export const LEGACY_IMPORT_ADAPTER = 'legacy-import';
export const LEGACY_HISTORY_PATH = '/import/legacy-history';
export const LEGACY_HISTORY_MAX_EVENTS = 1000;
export interface LegacyHistoryIdentities {
  eventGroups: string[][];
  recordIds?: string[];
  sporeIds?: string[];
  lineageIds?: string[];
  sessions?: string[];
  projectState?: true;
}
export type PlanStatus = (typeof PLAN_STATUSES)[number];

/** The channel a plan version arrived through. A row written before the column, or by a member that names none, reads NULL — which means "inferred from the key shape", the honest value rather than a guessed default. */
export const PLAN_SOURCES = ['path', 'tag', 'save'] as const;
export type PlanSource = (typeof PLAN_SOURCES)[number];

/** What a transcript is to its session: the session's own, or a delegated agent's written beside it. */
export const TRANSCRIPT_ROLES = ['primary', 'subagent'] as const;
export type TranscriptRole = (typeof TRANSCRIPT_ROLES)[number];

/** The most file paths one tool call records, and the longest one path may be. */
export const MAX_FILES_AFFECTED = 100;
export const MAX_FILE_PATH_CHARS = 1024;

const FILE_KEYS = ['file_path', 'path', 'notebook_path'] as const;
const MYCO_TOOL_FIELD_CHARS = 64;

/**
 * The Myco tool a harness's tool name designates: bare (`myco_search`), `<server>-<tool>` (`myco-myco_search`), or
 * `…<server>__<tool>` where the server segment is `myco` or ends in `_myco` (`mcp__myco__…`, `myco__…`, a plugin's
 * `mcp__plugin_<plugin>_myco__…`). Another server's tool of the same name is not Myco's.
 */
const MYCO_TOOL_NAME = /^(?:(?:.*__)?(?:\w*_)?myco__|myco-)?(myco_[a-z_]+)$/;

/** Myco tool metadata from the Myco server's named call or wrapped MCP request. */
export function mycoToolFields(toolName: string, input: unknown): { mycoTool?: string; mycoOp?: string } {
  if (toolName === 'call_mcp_tool') {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return {};
    const request = input as Record<string, unknown>;
    if (request.ServerName !== 'myco' || typeof request.ToolName !== 'string') return {};
    toolName = request.ToolName;
    input = request.Arguments;
  }
  const leaf = MYCO_TOOL_NAME.exec(toolName)?.[1];
  if (leaf === undefined) return {};
  const op = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>).op : undefined;
  return { mycoTool: leaf.slice(0, MYCO_TOOL_FIELD_CHARS), ...(typeof op === 'string' ? { mycoOp: op.slice(0, MYCO_TOOL_FIELD_CHARS) } : {}) };
}

/** The file paths a tool input names under its conventional path keys, or undefined when it names none. */
export function filesNamedByToolInput(toolInput: unknown): string[] | undefined {
  const record = typeof toolInput === 'object' && toolInput !== null ? toolInput as Record<string, unknown> : {};
  const files: string[] = [];
  for (const key of FILE_KEYS) {
    const v = record[key];
    if (typeof v === 'string' && v.length > 0 && v.length <= MAX_FILE_PATH_CHARS) files.push(v);
  }
  const patch = typeof toolInput === 'string' ? toolInput : record.patch ?? record.input;
  if (typeof patch === 'string' && patch.startsWith('*** Begin Patch')) {
    for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) {
      if (match[1]!.length <= MAX_FILE_PATH_CHARS) files.push(match[1]!);
    }
  }
  return files.length > 0 ? [...new Set(files)].slice(0, MAX_FILES_AFFECTED) : undefined;
}

/**
 * The dashboard controls an administrator uses to let a machine that already
 * belongs to a member sign in again: Settings › People and machines → Add a machine → For,
 * with that member picked. The dashboard renders these words and the member's
 * notices quote them, so the two cannot drift apart.
 */
export const INVITE_CONTROLS = {
  page: 'Settings › People and machines',
  invite: 'Invite a teammate',
  button: 'Add a machine',
  field: 'For',
} as const;

/**
 * The one act that restores a machine whose credential the Deployment will no
 * longer renew: `myco login` with the Deployment's address, approved in the
 * dashboard by the member the machine belongs to. The machine's identity stays
 * claimed by that member, so another member's approval, or an invitation for a
 * new member, is refused (`identity_claimed`). What the machine captured
 * meanwhile is delivered once it is signed in. A member with no dashboard
 * sign-in takes a link an admin makes for them.
 */
export const rejoinHint = (serverUrl?: string): string =>
  `run \`myco login ${serverUrl ?? '<address>'}\` and approve the code it prints in the dashboard, signed in as this machine's member `
  + `(no dashboard sign-in: an admin makes that member a link under ${INVITE_CONTROLS.page} → ${INVITE_CONTROLS.button} → ${INVITE_CONTROLS.field}, to pass to \`myco login\`)`;

/**
 * Why an invitation for a new member is refused on a machine that already
 * joined (#1209). A machine's identity (`machine_id`) is derived from the
 * machine itself, so every home on it signs in with the same identity unless
 * that home holds a `machine_id` file of its own; and the identity stays with
 * the member it first joined as, including after that member is removed. So one
 * machine holds one membership of a Deployment, and nothing moves it to
 * another member.
 */
export const MACHINE_IDENTITY_NOTE = 'A machine belongs to one member of a Deployment: every home on it signs in as the same machine '
  + 'unless that home holds a machine_id file of its own, and it stays that member\'s after the member is removed. '
  + 'Nothing moves a machine to another member';

/** The same fact as an administrator reads it, when removing a member. */
export const MEMBER_KEEPS_MACHINES = 'Their machines stay theirs: none of them can join this server as another member, and none can be moved to one.';

/** The same act as an administrator reads it, for a machine they stopped or whose credential ended. */
export const REJOIN_FOR_ADMIN = `To write again, the machine needs an invitation for its member `
  + `(${INVITE_CONTROLS.button} → ${INVITE_CONTROLS.field}: its member), redeemed with myco login <link>; `
  + 'an invitation for a new member is refused on that machine.';

/**
 * The path an invite link carries: `<origin>/join#<key>`. The dashboard builds
 * the link from it and `myco login` reads the same shape; the key rides in the
 * fragment, which no browser puts on the wire.
 */
export const JOIN_PATH = '/join';

/**
 * Why a machine's plan folder names too much to watch (#1393), or null when it names one folder: a folder is
 * captured whole, so an entry that is, or resolves to, the filesystem root (`/`), the home (`~`, `~/`) or the
 * project root (`.`) would capture every Markdown file beneath it, and one that climbs with `..` reaches past
 * where it starts. A `~` not followed by `/` names another account's home, and is refused with them.
 */
export function planFolderRefusal(entry: string): string | null {
  const segments = entry.split(/[\\/]+/);
  if (segments.includes('..')) return 'expected each path without a ".." segment';
  if (entry.startsWith('~') && !/^~[\\/]/.test(entry)) return entry === '~' ? 'expected a folder under the home, not the home itself' : 'expected a home path to start with ~/';
  const rooted = entry.startsWith('~') ? 'the home' : /^[\\/]/.test(entry) ? 'the filesystem root' : 'the project root';
  const named = segments.slice(entry.startsWith('~') ? 1 : 0).filter((s) => s !== '' && s !== '.');
  return named.length === 0 ? `expected a folder under ${rooted}, not ${rooted} itself` : null;
}

/**
 * Why a capture folder (`capture.auto_join_roots`) names no folder a machine can capture repositories under, or null
 * when it names one. A capture folder starts at the home (`~/`, or `~\` as Windows writes it), at the filesystem root
 * (`/`, or `\\server\share`), or at a drive (`C:\`, `C:/`), and names a folder beneath it: the home, the root or a
 * drive root itself would capture every repository on the machine, and one that climbs with `..` reaches past where it
 * starts. A relative folder names nothing a machine could resolve, nor does a `~` naming another account's home.
 */
export function captureFolderRefusal(entry: string): string | null {
  const segments = entry.split(/[\\/]+/);
  if (segments.includes('..')) return 'expected each path without a ".." segment';
  const home = entry === '~' || /^~[\\/]/.test(entry);
  const drive = /^[A-Za-z]:([\\/]|$)/.test(entry);
  if (!home && !drive && !/^[\\/]/.test(entry)) return 'expected a folder that starts with ~/, / or a drive';
  const rooted = home ? 'the home' : drive ? 'the drive' : 'the filesystem root';
  const named = segments.slice(home || drive ? 1 : 0).filter((s) => s !== '' && s !== '.');
  return named.length === 0 ? `expected a folder under ${rooted}, not ${rooted} itself` : null;
}

/** Named prompt roots are descendants of this machine's home, expressed without another machine's absolute paths. */
export function promptFileRootRefusal(entry: string): string | null {
  if (!/^~[\\/]/.test(entry)) return 'expected ~/ followed by a folder below the home; absolute paths, the home and its ancestors are not allowed';
  return planFolderRefusal(entry);
}

/** Every path-list reader and writer applies its declared folder rule. */
export function folderRule(kind?: 'capture' | 'prompt-files'): (entry: string) => string | null {
  return kind === 'capture' ? captureFolderRefusal : kind === 'prompt-files' ? promptFileRootRefusal : planFolderRefusal;
}

/**
 * The kinds of observation a spore records: the types `myco_spores` accepts, the Deployment stores and the dashboard
 * names, in one list, in the order the dashboard offers them.
 */
export const OBSERVATION_TYPES = [
  'decision', 'gotcha', 'bug_fix', 'discovery', 'wisdom', 'pattern', 'architecture', 'trade_off', 'cross-cutting',
] as const;
export type ObservationType = (typeof OBSERVATION_TYPES)[number];

export const MAX_PLAN_TEXT_BYTES = 4 * 1024 * 1024;

/** A larger plan remains part of the transcript, outside the separate plan collection. */
export function planTextRefusal(bytes: number) {
  if (bytes <= MAX_PLAN_TEXT_BYTES) return null;
  return {
    code: 'plan_cap' as const,
    reason: `Plan text is ${bytes} bytes. The limit is ${MAX_PLAN_TEXT_BYTES} bytes. The plan remains in the session’s transcript. Shorten it or split it into smaller plans to save it separately.`,
  };
}

/**
 * How long a machine holds what its agents do in a repository that has not joined (#1547): past it, the held capture
 * is discarded and the Deployment told `expired`.
 */
export const HELD_CAPTURE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The same window in whole days, as the words that name it say it. */
export const HELD_CAPTURE_TTL_DAYS = Math.round(HELD_CAPTURE_TTL_MS / (24 * 60 * 60 * 1000));

/**
 * Why a repository a member's machine met is not captured (#1547): outside the folders the machine captures, without
 * a remote, or refused by the Deployment: refused outright, refused while the Deployment keeps project creation with
 * admins, or held by an archived project.
 */
export const UNCAPTURED_REASONS = ['outside_folders', 'no_remote', 'refused', 'auto_create_off', 'archived'] as const;
export type UncapturedReason = (typeof UNCAPTURED_REASONS)[number];
export const isUncapturedReason = (value: unknown): value is UncapturedReason => (UNCAPTURED_REASONS as readonly unknown[]).includes(value);
/** The reasons only the machine can know, and so reports itself; the Deployment records the others as it refuses. */
export const MACHINE_UNCAPTURED_REASONS = ['outside_folders', 'no_remote'] as const;

/** Where a machine asks which project a repository joins: `{ rootKey, label, remote? }`. */
export const RESOLVE_PROJECT_PATH = '/members/projects/resolve';
/** What a person is told of a repository whose address belongs to a Project they may not see, whatever state it is in. */
export const REPOSITORY_HELD = 'That repository is already connected to a Project you are not in. Ask an administrator to add you.';
/** Where a member looks up an existing Project by the normalized repository remote. */
export const PROJECT_BY_REMOTE_PATH = '/members/projects/by-remote';
/** Where the operator machine's setup turns automatic server updates on, as an administrator. */
export const SERVER_UPDATE_CONSENT_PATH = '/members/server-updates/automatic';
/** Where a machine says which folders it captures repositories under, for itself alone. */
export const CAPTURE_FOLDERS_PATH = '/members/capture-folders';
export const AUTO_JOIN_ROOTS_LEAF = 'capture.auto_join_roots';
/** The field of a create call that carries a Myco 1.4 Project's own id, which only an administrator's sign-in may send. */
export const LEGACY_PROJECT_ID_FIELD = 'legacyProjectId';
/** Every reason a server names when it creates no Project. Any other answer leaves open whether it did. */
export const PROJECT_CREATION_REFUSALS = ['invalid_field', 'auto_create_off', 'refused', 'used', 'archived', 'no_project', 'not_admin'] as const;
/** Where a machine reports a repository it will not join on its own: `{ rootKey, label, remote?, reason }`. */
export const REPORT_UNCAPTURED_PATH = '/members/uncaptured';
/**
 * Where a machine says what became of a repository it reported: `{ rootKey, state }`. `connected` forgets the report
 * (a `myco member join` connected it); `left` forgets it and stops the machine being told to connect it (`myco member
 * leave` opted it out); `quiet` forgets it, as it lies under a folder the machine never asks about
 * (`capture.quiet_roots`, `capture.quiet_folders`) or is dismissed, and is accepted (`persisted: true`, `changed` saying
 * whether a report was waiting) even when none was; `withdrawn` does the same for a missing folder or a locally connected clone;
 * `full` and `expired` record that the machine stopped holding its capture.
 *
 * Every report and resolve also carries `held` (what the machine holds of the repository's capture now) and
 * `sessions` (how many sessions met it after the machine last reported it), and `folders` (`EnclosingFolder[]`, the
 * folders around it, nearest first). A resolve that carries `asked: false` is of a repository its person is never asked
 * about: it joins as any other does, and one that cannot is not listed, whatever kept it from joining.
 */
export const UNCAPTURED_STATE_PATH = '/members/uncaptured/state';
/** What a machine holds for a repository it could not capture: its capture, held; held no more past the cap; or discarded with age. */
export const HELD_STATES = ['held', 'full', 'expired'] as const;
export type HeldState = (typeof HELD_STATES)[number];
/** A repository key: the hex digest a machine derives from the repository's path, which never leaves the machine. */
export const ROOT_KEY_PATTERN = /^[0-9a-f]{16,64}$/;

/** The forms a git remote may arrive in; anything else is not a remote. Credentials, port and scheme never reach the name. */
const SCP_FORM = /^(?:(?<user>[^@/\s]+)@)?(?<host>[^:/\s]+):(?<path>[^\s]+)$/;
const URL_SCHEMES = new Set(['ssh:', 'git:', 'http:', 'https:', 'git+ssh:', 'git+https:']);

/** The most a stored remote may carry, bounding a caller that would grow one without limit. */
export const MAX_REMOTE_CHARS = 512;

const tidy = (host: string, rawPath: string): string | null => {
  const path = rawPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  if (path.length === 0) return null;
  const name = `${host.toLowerCase()}/${path}`;
  return name.length <= MAX_REMOTE_CHARS ? name : null;
};

/**
 * One repository's canonical name — `<host>/<path>` — or null when the value is
 * not a git remote at all.
 *
 * Null is what keeps the tenancy argument's two branches disjoint: a value the
 * Project id grammar accepts is an id, a value this accepts is a remote, and
 * anything else resolves to nothing.
 */
export function normalizeRemote(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_REMOTE_CHARS) return null;

  if (trimmed.includes('://')) {
    let url: URL;
    try { url = new URL(trimmed); } catch { return null; }
    if (!URL_SCHEMES.has(url.protocol) || url.hostname.length === 0) return null;
    return tidy(url.hostname, url.pathname);
  }

  // A local path is never a remote: a drive letter is no host, and no remote's path holds a backslash.
  if (trimmed.includes('\\')) return null;
  const scp = SCP_FORM.exec(trimmed);
  if (scp?.groups === undefined) return null;
  const { host, path } = scp.groups;
  if (host === undefined || path === undefined || path.startsWith('/') || /^[A-Za-z]$/.test(host)) return null;
  return tidy(host, path);
}


/** Additive refusal codes on the device and dashboard sign-in protocols. */
export const AUTH_SETUP_CODES = {
  noOwner: 'no_owner', unclaimed: 'unclaimed', ownerLinkDenied: 'owner_link_denied', signInUnconfigured: 'sign_in_unconfigured',
} as const;
/** Optional identity fields on successful join and member device-poll answers. */
export interface JoinedMemberIdentity {
  memberLabel?: string | null;
  owner?: boolean;
}

/** The invitation key issued by a Deployment. */
export { ENROLLMENT_KEY_PATTERN } from './secret-shapes.js';

/** Credential rotation window and replay refusal shared by both sides of the wire. */
export const MEMBER_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MEMBER_TOKEN_REFRESH_WINDOW_MS = MEMBER_TOKEN_TTL_MS / 4;
export const LINEAGE_REPLAYED_CODE = 'lineage_replayed';

/** A known bearer for a removed runner. */
export const RUNNER_REMOVED_CODE = 'runner_removed';

export const deviceRefusal = vocabulary(
  AUTH_SETUP_CODES.noOwner, 'not_admin', 'runner_not_found', 'runner_name_ambiguous', 'slow_down', 'invalid_request',
  'invalid_grant', 'identity_claimed', 'expired_token', 'access_denied', 'authorization_pending', 'invalid_user_code',
  'request_finished', 'approval_refused',
);
export type DeviceRefusal = typeof deviceRefusal.values[number];
