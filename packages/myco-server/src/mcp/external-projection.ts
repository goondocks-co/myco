/**
 * What an access key may call and, for each call, every field it may read.
 *
 * A field that is not named here is left out of the answer, at any depth, so a
 * field added to an answer stays unseen by access keys until it is named. Who
 * wrote a record, whose session it is, a session's family and its conversation
 * are not named: a key reads the knowledge, not the people.
 */
import { NO_OP } from '../core/tool-catalogue.js';

/** Counts by name, where the names are data. */
const COUNTS = Symbol('counts');
/** `true` is a plain value or a list of them; an object names its own fields, and so does each item of a list. */
type Seen = true | typeof COUNTS | SeenFields;
interface SeenFields { readonly [field: string]: Seen }

const named = <const F extends string>(...fields: F[]) => Object.fromEntries(fields.map((field) => [field, true])) as Record<F, true>;

/** What a refusal says, on any call: what was wrong and the call to make next. */
const REFUSAL: SeenFields = {
  ...named('ok', 'error', 'code', 'message', 'reason', 'classifier', 'retryable', 'counting', 'repair', 'spore_id', 'status', 'revision'),
  repairCall: named('tool', 'op', 'page', 'id'),
};

const RELEASE: SeenFields = { ...named('state', 'confidence', 'ref', 'reason', 'checkedAt'), latestCheck: named('status', 'failure', 'finishedAt') };

const SEARCH: SeenFields = {
  hits: {
    ...named('id', 'type', 'title', 'preview', 'score', 'created_at', 'status', 'learned_at', 'successor_id', 'successor_ids', 'observation_type', 'session_id', 'prompt_id'),
    turn: named('prompt_id', 'preview', 'text_chars', 'stored'),
    retrieve: { tool: true, input: named('op', 'id', 'prompt_id') },
    release: named('state', 'confidence', 'ref', 'checked_at', 'propagating'),
    section: named('id', 'heading'),
  },
  ...named('mode', 'provider_unavailable', 'fallback_reason', 'note', 'partial', 'asOf', 'nextCursor'),
  wordTruncation: named('actual', 'searched', 'words'),
  candidateWords: named('kind', 'omitted'),
  coverage: named('state', 'pendingBlobs', 'horizon'),
};

const PLAN = named('id', 'title', 'status', 'progress', 'prompt_id', 'tags', 'created_at', 'updated_at');

const SESSION: SeenFields = {
  ...named('id', 'agent', 'branch', 'started_at', 'ended_at', 'status', 'title', 'summary', 'prompt_count', 'turnCount', 'tool_count'),
  titleCoverage: named('throughTurnKey', 'throughTurnCount', 'throughTurnRevision', 'lastTurnKey', 'lastTurnRevision', 'current'),
};
const SESSION_IN_FULL: SeenFields = {
  ...SESSION,
  ...named('toolEvidenceReady', 'toolCalls', 'failedTools', 'mycoCalls', 'scriptCalls', 'unplacedToolCalls', 'nestedToolCalls', 'filesEdited', 'observedFilesEdited', 'personTurns', 'promptEntries'),
  visibility: named('toolCalls', 'failedTools', 'mycoCalls', 'filesEdited', 'commits', 'nestedToolCalls'),
  toolsByName: named('toolName', 'count'),
  fileEdits: named('state', 'count', 'observed'),
  counts: { ...named('userPrompts', 'mycoCalls', 'prompts', 'promptEntries', 'toolCalls', 'failedTools', 'responses', 'plans', 'attachments', 'toolsWithTurns'), toolsUsed: COUNTS },
  release: RELEASE,
};

const SPORE = named('id', 'session_id', 'observation_type', 'status', 'revision', 'content', 'agent_line', 'context', 'importance', 'file_path', 'tags', 'content_hash', 'properties',
  'provenance_kind', 'provenance_ref', 'created_at', 'observed_at', 'learned_at', 'source_created_at', 'updated_at', 'erased_at', 'embedded', 'sources', 'origin', 'superseded_by');

const SKILL = named('name', 'description', 'when_to_use');

/** Each call an access key may make, with the fields its answer may carry. A call that is not here does not exist for one. */
export const EXTERNAL_FIELDS = {
  myco_search: { [NO_OP]: SEARCH },
  myco_cortex: { instructions: named('content', 'project_id', 'configured') },
  myco_plans: {
    list: { plans: { ...PLAN, preview: true }, ...named('has_more', 'cursor', 'body_call') },
    get: { ...PLAN, content: true, resolution: named('note', 'resolved_at', 'superseded_by', 'evidence') },
  },
  myco_sessions: { list: { sessions: SESSION, cursor: true }, get: SESSION_IN_FULL },
  myco_skills: { list: SKILL, get: { ...SKILL, ...named('body', 'references') } },
  myco_spores: {
    list: { spores: SPORE, ...named('has_more', 'cursor', 'total') },
    get: { ...SPORE, predecessors: true, resolution: named('action', 'reason', 'new_spore_id', 'created_at') },
    save: { ...named('id', 'observation_type', 'created_at', 'duplicate', 'near_matches_incomplete'), near_matches: named('id', 'revision', 'observation_type', 'agent_line', 'same_lesson') },
    supersede: named('old_spore', 'new_spore', 'duplicate'),
  },
} as const satisfies Readonly<Record<string, Readonly<Record<string, SeenFields>>>>;

function seen(fields: Seen, value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => seen(fields, item)).filter((item) => item !== undefined);
  if (value === null || typeof value !== 'object') return value;
  if (fields === true) return undefined;
  if (fields === COUNTS) return Object.fromEntries(Object.entries(value).filter(([, count]) => typeof count === 'number'));
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    const shown = Object.hasOwn(fields, key) ? seen(fields[key]!, item) : undefined;
    return shown === undefined ? [] : [[key, shown]];
  }));
}

/** An answer as an access key reads it: the fields named for that call, and no others. */
export function projectExternal(tool: string, op: string, value: unknown): unknown {
  const fields = (EXTERNAL_FIELDS as Readonly<Record<string, Readonly<Record<string, SeenFields>>>>)[tool]?.[op];
  return seen({ ...REFUSAL, ...fields }, value);
}

const IDENTITY_FILTERS = ['agent_id', 'author', 'user'] as const;

/** Whether a call filters by identity, which would tell an access key what its answers leave out. */
export const namesIdentity = (input: Record<string, unknown>): boolean => IDENTITY_FILTERS.some((key) => input[key] !== undefined);
