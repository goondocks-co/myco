import { DECISION_PAGE } from '@goondocks/myco-shared/decision-contract';
import { defaultSearchPlan, planStatus } from '@goondocks/myco-shared/member-protocol';
import { decisionProvider, decisionStanding } from '@goondocks/myco-shared/vocabulary';
import { searchContract } from '@goondocks/myco-shared/search-contract';
import { SEARCH_CHECK_PLACES, SEARCH_QUESTION_LIMIT, searchAnswerKind, searchQuestionStanding } from '@goondocks/myco-shared/search-check';
import { TURN_PAGES } from '../content/session-pages.js';
import { TURN_COLLECTIONS } from '../content/session-turns.js';
import { FAMILY_CHAIN_DEPTH, FAMILY_COLLECTION, FAMILY_PAGE_MAX } from '../read/lineage.js';
import { OPTIONAL_TEXT_BOUNDS, MAX_SPORE_ID_CHARS, MAX_SPORE_TAG_CHARS, PROVENANCE_REF_MAX, COMMIT_REF_MIN_CHARS, COMMIT_REF_MAX_CHARS } from '../core/spore-input-contract.js';
import { DEFAULT_SPORE_LIMIT, MAX_SPORE_CONTENT_BYTES, MAX_SPORE_LIMIT, SPORE_ORIGINS } from '../core/spores.js';
import { MAX_MIN_SOURCES } from '../db/spores/origins.js';
import { searchRepairCall, searchRepairCause, type ListNarrowing } from '../core/search-repair.js';
/**
 * The MCP tool definitions this Deployment serves.
 *
 * Every tool of ledger §7.3, served verbatim on `tools/list`. A call
 * addresses a Project through the request's Project header or the `project`
 * argument. Its arguments are validated against `inputSchema` by
 * `validate.ts` before any handler runs, and each definition's annotations
 * say whether any of its ops writes.
 */
import { PROJECT_PIVOT, type ServedTool } from '../core/tool-catalogue.js';
import { DEFAULT_PAGE, MAX_PAGE } from '../read/scope.js';
import { AGENT_LINE_MAX_CHARS, MIN_PROMPT_CHARS, PREVIEW_NEAR_CUT, PROMPT_PREVIEW_MAX_CHARS } from '../core/injection.js';
import { AGENT_LINE_NOTATION_RULES, AGENT_LINE_RULE } from '../core/agent-line.js';
import { OBSERVATION_TYPES } from '@goondocks/myco-shared/member-protocol';
import { SPORE_MIN_CALIBRATION } from '@goondocks/myco-shared/relevance';
import { ARTIFACT_KINDS } from '../core/session-artifacts.js';
import { limitBounds, queryBounds, RELEASE_CONFIDENCE, RELEASE_STATES, SEARCH_MAX_LIMIT, SEARCH_MAX_TERMS, SEARCH_WORD_CEILING, SEARCH_RELEVANCE_WEIGHTS, SEARCH_QUERY_MAX_CHARS, SEARCH_STOPWORDS, SEARCH_TOOL_LIMIT, SEARCH_FILTER_TYPES, SEARCH_MATCHES, SEARCH_MODES, SEARCH_ORDERS, SEARCH_WINDOW_TTL_MS, type SearchInput } from '@goondocks/myco-shared/search-types';

/**
 * What the tenancy argument means on the member surface.
 *
 * A read that names no Project reads the request's own Project header, which is
 * the Project the member's credential is bound to. A write names its Project or
 * is refused: a member credential reaches every Project of the Deployment, so an
 * unnamed write would land wherever the transport happened to point.
 */
/** The call that reads one plan's body, which a plan list never carries: the list answer and the tool description both name it. */
export const PLAN_BODY_CALL = 'myco_plans {"op":"get","id":"<id>"}';

const PROJECT_DESCRIPTION = "The Project this call reads or writes: a project id, or the repository's git remote. Optional on a read, which falls back to this request's own Project; required on a write. An unknown Project answers not found.";

export interface JsonSchemaProperty {
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  maxItems?: number;
  minItems?: number;
  type?: string | string[];
  enum?: readonly unknown[];
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
  description?: string;
}

interface ToolInputSchema {
  examples?: Record<string,unknown>[];
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
}

interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDefinition {
  inputRepair?: string;
  /** Fields whose domain validator consults persisted state before judging shape; '*' delegates the entire input. */
  handlerValidated?: readonly string[];
  /** Arguments the tool no longer takes, each refused by name with why and the call that replaces it, both built from the refused call's own input; never declared in the schema. */
  retiredArguments?: Readonly<Record<string, (input: Readonly<Record<string, unknown>>) => { actual: string; next: { tool: string } & Record<string, unknown> }>>;
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  annotations?: ToolAnnotations;
  /** The ops that destroy what they name, on a tool whose other ops do not: its destructive hint holds only where one of these is offered. */
  destructiveOps?: readonly string[];
  /** The arguments one op alone takes: a surface that does not offer the op does not list them. */
  argumentsOf?: Readonly<Record<string, readonly string[]>>;
  cortex?: { guidance: string; priority?: number };
}

/** The definition as a surface that answers only `ops` offers it: its `op` enum, its destructive hint and the arguments of one op alone narrowed to them. */
export function offeringOps(definition: ToolDefinition, ops: readonly string[]): ToolDefinition {
  const { annotations, destructiveOps, argumentsOf = {}, inputSchema } = definition;
  const unoffered = new Set(Object.entries(argumentsOf).flatMap(([op, names]) => ops.includes(op) ? [] : names));
  const properties = Object.fromEntries(Object.entries(inputSchema.properties).filter(([name]) => !unoffered.has(name)));
  return {
    ...definition,
    ...(annotations === undefined || destructiveOps === undefined ? {} : { annotations: { ...annotations, destructiveHint: destructiveOps.some((op) => ops.includes(op)) } }),
    inputSchema: { ...inputSchema, properties: { ...properties, op: { ...inputSchema.properties.op!, enum: [...ops] } } },
  };
}

/** A definition of one of the catalogued tools; the run-only surface declares its own beside these. */
type ServedToolDefinition = ToolDefinition & { name: ServedTool };

/**
 * A retired spore-list text filter's refusal: the same text as a spore search through the one list-to-search translation,
 * narrowed as the list is (its status, `defaultStatus` where the list has one, its type and Project), naming `agent_id`,
 * which search cannot apply.
 */
export const searchInstead = (defaultStatus?: string) => (input: Readonly<Record<string, unknown>>) => {
  const text = (value: unknown) => typeof value === 'string' && value !== '' ? value : undefined;
  const status = input.status === undefined ? defaultStatus : text(input.status) === 'all' ? undefined : text(input.status);
  const project = text(input.project);
  const narrowing: ListNarrowing = { type: 'spore', text: String(input.search), ...(project === undefined ? {} : { projects: [project] }),
    status, observationType: text(input.observation_type) ?? text(input.type), unsupported: text(input.agent_id) === undefined ? [] : ['agent_id'] };
  return { actual: searchRepairCause('search', narrowing), next: searchRepairCall(narrowing) };
};

const listFilters = (input: Readonly<Record<string, unknown>>) => Object.fromEntries(['status', 'observation_type', 'agent_id', 'origin', 'min_sources', 'limit', 'project']
  .filter(key => input[key] !== undefined).map(key => [key, input[key]]));

type SearchEnums = {
  type: typeof SEARCH_FILTER_TYPES; mode: typeof SEARCH_MODES; order: typeof SEARCH_ORDERS;
  match: typeof SEARCH_MATCHES; release_state: typeof RELEASE_STATES; release_confidence: typeof RELEASE_CONFIDENCE;
};
type SearchProperties = {
  [K in keyof SearchInput]-?: JsonSchemaProperty & {
    type: K extends 'limit' ? 'integer' : NonNullable<SearchInput[K]> extends number ? 'number' : 'string';
  } & (K extends 'query' ? typeof queryBounds : K extends 'limit' ? typeof limitBounds
    : K extends keyof SearchEnums ? { enum: SearchEnums[K] } : unknown);
};
const { answer, hit, coverage, options } = searchContract.fields;

const definitions: readonly ServedToolDefinition[] = [
  {
    "name": "myco_search",
    "description": `Search this project's memory for why the code is the way it is: past decisions, gotchas, fixes and plans. Use it first, before you review a change, choose a design or debug something strange. Ask one plain question or name one topic. Search ranks current spores and plan sections together, then lists sessions and turn cards. A plan hit shows the plan title, section heading and a passage. Several sections can open the same plan. Use each hit's ${hit.retrieve} hint to read the source. Hits include ${hit.status}, ${hit.learned_at} and stable IDs. Spores include ${hit.observation_type} and lead with agent_line. Retired spores name ${hit.successor_id} or ${hit.successor_ids}. Omit status for active spores and ${defaultSearchPlan.values.join(' or ')} plans. Name a status to search history or use status "all". The default combines ranks by meaning and by any matching word. With no vectors it uses words alone. Word search returns its best matches first; matching text in the title or line counts ${SEARCH_RELEVANCE_WEIGHTS.headline / SEARCH_RELEVANCE_WEIGHTS.body} times body text. Words found in more than ${SEARCH_WORD_CEILING} records of one kind do not select relevance candidates for that kind, but still contribute to their scores. ${answer.candidateWords} lists these very common words. The newest matches are always ranked with them. ${answer.nextCursor} continues through the rest using newer history first. ${answer.partial}: true means more history remains outside this window. ${answer.coverage}.${coverage.horizon} is its time edge when newer history was selected, otherwise null. An answer never counts its matches. Queries must contain 1–${SEARCH_QUERY_MAX_CHARS} characters; longer queries are refused. Semantic search embeds the whole question. Word search ignores common words (${SEARCH_STOPWORDS.slice(0, 5).join(', ')}, …) and searches up to ${SEARCH_MAX_TERMS} distinct meaningful words, preferring words with fewer matches; ${answer.wordTruncation} reports actual and searched counts and the selected words when shortened, including semantic fallback. A search's later pages last ${SEARCH_WINDOW_TTL_MS / 60_000} minutes; an expired one answers cursor_expired: request the first page again. Example: {"query":"cobalt cache","type":"spore","mode":"fts"}`,
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    },
    "cortex": {
      "guidance": "Use to find prior decisions, bugs, plans, sessions and captured conversation text. Follow each result's retrieve hint to fetch its entity; card hits identify the session and prompt.",
      "priority": 20
    },
    "inputSchema": {
      "type": "object",
      "properties": {
        "mode": {
          "type": "string",
          "enum": SEARCH_MODES,
          "description": `Auto and semantic combine word and meaning ranks. Explicit all-word matching (match_all), card-only searches, spore history, empty vector results, restrictive filters and unavailable providers can return words alone with ${answer.fallback_reason}. Use fts for word search alone. ${answer.coverage} describes the word index.`
        },
        "session_id": { "type": "string", "description": "Filter by session ID." },
        "query": {
          "type": "string",
          ...queryBounds,
          "description": `Natural language question, 1–${SEARCH_QUERY_MAX_CHARS} characters. Semantic search embeds it whole; word search and semantic fallback use up to ${SEARCH_MAX_TERMS} meaningful words, preferring rarer distinct words, and report the selected words in ${answer.wordTruncation}. Example: cobalt cache`
        },
        "type": {
          "type": "string",
          "enum": SEARCH_FILTER_TYPES,
          "description": "Filter by entity type (default: all). A card is one turn of a conversation."
        },
        "limit": {
          "type": "integer",
          ...limitBounds,
          "description": `Max hits, 1–${SEARCH_MAX_LIMIT} (default: ${SEARCH_TOOL_LIMIT})`
        },
        "match": {
          "type": "string",
          "enum": SEARCH_MATCHES,
          "description": "any matches at least one word and is the default for ranked questions about current knowledge. all requires every selected word and uses word search alone. Word-only mode, time order and history default to all."
        },
        "observation_type": {
          "type": "string",
          "description": "Optional filter for spore observation type (decision, gotcha, discovery, etc.)"
        },
        "status": {
          "type": "string",
          "description": `Use all for every status; otherwise an exact status filter. Omit for active spores and ${defaultSearchPlan.values.join('/')} plans. Use superseded, consolidated or obsolete for spore history, completed or abandoned for past plans.`
        },
        "release_state": {
          "type": "string",
          "enum": RELEASE_STATES,
          "description": "Optional filter for release provenance state"
        },
        "release_confidence": {
          "type": "string",
          "enum": RELEASE_CONFIDENCE,
          "description": "Optional filter for release provenance confidence"
        },
        "since": {
          "type": "number",
          "description": "Optional created_at lower bound in epoch seconds"
        },
        "until": {
          "type": "number",
          "description": "Optional created_at upper bound in epoch seconds"
        },
        "agent": {
          "type": "string",
          "description": "Filter by the agent of the session a result belongs to, exactly (for example codex)."
        },
        "branch": {
          "type": "string",
          "description": "Filter by the git branch of the session a result belongs to, exactly."
        },
        "order": {
          "type": "string",
          "enum": SEARCH_ORDERS,
          "description": `relevance (default) returns the best matches first, then continues through the rest using newer history first. time lists the matches of one type (spore, plan or card) oldest first. When ${answer.nextCursor} is present, repeat the same search with that cursor for more results.`
        },
        "cursor": {
          "type": "string",
          "description": "The nextCursor an earlier answer to the same search returned; the answer then lists the hits after it. Example: {\"query\":\"cobalt\",\"type\":\"spore\",\"mode\":\"fts\",\"cursor\":\"eyJvIjoi...\"}"
        },
        [PROJECT_PIVOT]: {
          "type": "string",
          "description": PROJECT_DESCRIPTION
        }
      },
      "required": [options.query]
    } satisfies ToolInputSchema & { properties: SearchProperties & Record<typeof PROJECT_PIVOT, JsonSchemaProperty> }
  },
  {
    "name": "myco_cortex",
    "description": `Retrieve project intelligence. op: "instructions" (default) returns the Deployment's session-start instructions and this project's id. op: "projects_activity" returns each project's last activity and active flag. op: "canopy_map" returns the project's repository map as markdown and the repository commit it describes. op: "prompt_preview" answers what prompt-time memory would attach in this project for one prompt's text, by the selection the prompt hook runs, with no session and nothing recorded as delivered: chosen_by (decision_model, where one judges the notes as it does in a session a person drives, distance, or null where a gate closed first), judged (each note the model judged, how likely it is to help and whether it was attached), attached (each item in order, with the mutual_proximity and similarity where distance chose it), left_out (at most ${PREVIEW_NEAR_CUT} scored spores nearest the cut, each with the rule that stopped it), cut, context (the block's text), skipped (the gate that closed, or null), counts at each selection stage, and took_ms. It requires prompt, 1 to ${PROMPT_PREVIEW_MAX_CHARS} characters; a prompt under ${MIN_PROMPT_CHARS} characters answers skipped "short_prompt". Spores matched but fewer than ${SPORE_MIN_CALIBRATION} of them calibrated answers skipped "too_few_calibrated" with too_few_calibrated naming the calibrated count and the minimum; skipped "empty" means nothing reached the cut, and "none_likely" that the decision model found no note likely enough to help. op: "retrieval_check" returns whether this project's search finds the answers it should: the questions the project keeps, those whose answer was not found first, each with its answer, its standing (${searchQuestionStanding.values.join(', ')}) and its place among notes and plan sections, up to ${SEARCH_CHECK_PLACES}; result, the totals of the newest check; weekAgo, the same a week before with the trend, by the share found, then the share found first; and check, what the check is doing now. Myco asks the questions once a day through the search myco_search uses. To ask for a check now, or keep or remove a question, use myco_spores op "retrieval_check_now", "retrieval_question_add" and "retrieval_question_remove". op: "storage", for an administrator's own sign-in, returns how full this server's database is: its size and limit in bytes, its growth a day, when it would reach the limit at that rate, and an estimate of what holds the space by kind of record and by project; a figure the server cannot know says unknown and why. op: "server_update", for an administrator, returns the serving release, channel, automatic policy and revision, newest release seen, when its machine last looked for one, whether a look is waiting, operator, last request and how many jobs are running. op: "decision_models", for an administrator's own sign-in, returns which decision model this server asks short yes-or-no questions and why: answering (${decisionProvider.values.join(' or ')}, or null), askedAgain (a held provider the next question asks once, or null), why, providers (each with its standing: ${decisionStanding.values.join(', ')}; its hold; and what text it is sent), thresholds, and spend over the kept hours. op: "decisions", for an administrator's own sign-in, returns the newest ${DECISION_PAGE} decisions Myco made with one: what each was about, the records it compared with how likely each was, which notes a prompt was given, whether it changed anything, and whether a person called it right or wrong; then what was decided in the last day and how often each model was called right. A person answers them on the dashboard under Settings → Decisions. op: "agents", for an administrator's own sign-in, returns who does Myco's own work: the ordered list of agents and logins with its revision, each login by name and kind and never its value, how each entry stands on each runner (ready, untested, cannot or unknown, with the reason and its fix), the kinds of work that wait there, and what moved to a later entry or stopped; the list is changed on the dashboard under Settings → Agents. op: "plugins", for an administrator's own sign-in, returns the plugins added to this server with the list's revision, each with its whole manifest, who added it and when it was removed; plugins are added, edited and removed on the dashboard under Settings → Plugins. op: "signals", returns what is not as it should be or is worth knowing, as the dashboard shows the person who asks: of the whole server to an administrator, and of their own machines to anyone else: items (each signal with its kind, its facts, which line of Health it affects and its standing: needs_person, with the step that ends it; repairing, where Myco is putting it right by itself; or noted, where nobody has anything to do), unavailable (checks that could not be read, so an empty list is not all clear) and storage. Example: {"op":"prompt_preview","prompt":"How do we retry a stalled delivery?"}`,
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    },
    "cortex": {
      "guidance": "Read standing guidance and the project id with instructions, orient in the repository with canopy_map, and see project activity with projects_activity. Use prompt_preview to see what memory a prompt would attach and why. Use retrieval_check to see which of the project’s kept questions search answers and which it misses. Use server_update to read the server’s update state, storage to see how full the server's database is, decision_models to see which decision model answers and why, decisions to see what Myco decided with one, and agents to see which agent and login do Myco's own work, what moved and what waits. Use plugins to see which other tools this server is extended with, and how. Use signals to see what on the server, or on the person’s own machines, needs them, what Myco is repairing by itself and what is only worth knowing. Use myco_search for targeted recall.",
      "priority": 10
    },
    "inputSchema": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "instructions",
            "digest",
            "canopy_map",
            "canopy_entry",
            "notifications",
            "maintenance_summary",
            "projects_activity",
            "prompt_preview",
            "retrieval_check",
            "storage",
            "decision_models",
            "decisions",
            "agents",
            "plugins",
            "signals",
            "server_update"
          ],
          "description": "Operation (default: \"instructions\")"
        },
        "prompt": {
          "type": "string",
          "minLength": 1,
          "maxLength": PROMPT_PREVIEW_MAX_CHARS,
          "description": `For op: "prompt_preview": the text of one prompt, 1 to ${PROMPT_PREVIEW_MAX_CHARS} characters.`
        },
        [PROJECT_PIVOT]: {
          "type": "string",
          "description": PROJECT_DESCRIPTION
        }
      }
    }
  },
  {
    "name": "myco_plans",
    "description": `Manage implementation plans. op: \"list\" (default) returns one page of plan summaries, newest edit first — each with its title, status, a preview of its opening and its task-list progress, never its body — with has_more, the cursor of the next page, and body_call, the call that reads one plan's body: ${PLAN_BODY_CALL}; pass that cursor back to continue. Cursors mark a position, not a snapshot: a plan edited between pages moves to the head and may be absent from the continuation; a fresh first page shows it. To find plans by what they say, call myco_search with type \"plan\". op: \"get\" returns one plan with content by id. op: \"save\" requires project and the current session_id. It creates a plan for a session with content and exactly one of source_path (file-backed) or plan_key (non-file-backed), never both, or updates an existing plan when id is passed. On update, content is optional — omit it for a status-only transition (e.g. active → in_progress → completed). Status defaults to \"active\". Keep unused plans with status \"abandoned\". op: \"receive\" takes over a handoff: it requires id, project and the current session_id, answers what get answers with handed_over_by, the session that handed the work over, and keeps that this session was given it, so that both sessions show each other. That is the session the plan's handoff names, if it saved this plan itself; otherwise handed_over_by is null, not_linked says so and nothing is kept; receiving it again changes nothing. List example: {\"op\":\"list\",\"status\":\"in_progress\",\"limit\":20}`,
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": true,
      "idempotentHint": true,
      "openWorldHint": false
    },
    "cortex": {
      "guidance": "Use op: \"list\" before creating a new plan or spec, or when existing plans may already cover the work. Use op: \"get\" with a plan id to read a specific plan in full — including picking up a plan created in an earlier session by its id. Use op: \"receive\" instead when that plan carries a handoff for this session. Use op: \"save\" when you create or materially revise a plan, and pass status: \"in_progress\" when you start working through it so the Sessions UI surfaces it as the active plan; mark it status: \"completed\" (or \"abandoned\") when the work concludes. To update an existing plan (status or content) from any session, call op: \"save\" with its id. Plans default to status: \"active\" — that means written-but-not-yet-executing; \"in_progress\" means execution has begun.",
      "priority": 50
    },
    "inputSchema": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "list",
            "get",
            "save",
            "receive",
            "delete"
          ],
          "description": "Operation (default: \"list\")"
        },
        "id": {
          "type": "string",
          "description": "Plan id. Required for op: \"get\" and op: \"receive\"; for op: \"save\", update this existing plan and preserve its logical key."
        },
        "session": {
          "type": "string",
          "description": "Filter list to plans belonging to this session; mutually exclusive with id."
        },
        "session_id": {
          "type": "string",
          "description": "Current calling session id, required for op: \"receive\" and for every op: \"save\" including status-only updates"
        },
        "content": {
          "type": "string",
          "description": "Markdown plan content to persist for op: \"save\""
        },
        "source_path": {
          "type": "string",
          "description": "Path to the plan file when the plan is also written to disk. Pass this OR plan_key, never both."
        },
        "plan_key": {
          "type": "string",
          "description": "Stable key for non-file-backed plans. Pass this OR source_path, never both."
        },
        "title": {
          "type": "string",
          "description": "Optional explicit title for op: \"save\""
        },
        "status": {
          "type": "string",
          "enum": [...planStatus.values, "all"],
          "description": `Filter by status for op: \"list\" (\"all\" means unfiltered) or set writable plan status for op: \"save\" (${planStatus.values.join(', ')} only)`
        },
        "tags": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Tags for discoverability — component names, technologies, concepts"
        },
        "prompt_id": {
          "type": "string",
          "description": "For op: \"save\" creating a plan: an optional prompt placement hint within its session, captured by this machine. Ignored on update. It is not citation or authority."
        },
        "limit": {
          "type": "number",
          "description": `Max results for op: \"list\" (default ${DEFAULT_PAGE}, at most ${MAX_PAGE})`
        },
        "cursor": {
          "type": "string",
          "description": "For op: \"list\": the cursor an earlier list answered; the list continues after it with the same status and session. Example: {\"op\":\"list\",\"status\":\"active\",\"cursor\":\"1762300000000:3f0c\"}"
        },
        [PROJECT_PIVOT]: {
          "type": "string",
          "description": PROJECT_DESCRIPTION
        }
      }
    }
  },
  {
    "name": "myco_sessions",
    "description": `Read sessions and their conversations. list (default) returns {sessions,cursor}; pass cursor with the same filters for older pages. get requires id and returns metadata plus a paged turns list; get with id and prompt_id opens that turn's prompt, replies and tool summary through the shared conversation reader (at most ${TURN_PAGES} document pages). get with id and collection "family" (no prompt_id) answers the session's family, the read its page shows: session, startedBy and continues (each {outside:false,projectId,sessionId}, a live session of this Project or of another one you may read, or {outside:true} for one you cannot be told of, carrying nothing else), continued (the facts of the session it continues when it was also started by one, else null), chain (the sessions above it, nearest first, at most ${FAMILY_CHAIN_DEPTH}), chainEnd (root, outside, loop or depth), children (one page of the direct children of of, the session, one on its chain or the one it continues, by start; at most ${FAMILY_PAGE_MAX}), cursor (bound to this Project, session and of), workedWith (the sessions it gave work to or was given work by, each with its exchanges, newest first; only those you may be told of by name) and threads (sub-agents inside the session, never sessions). Each related session carries projectId, and projectName where that is another Project; open it with that project. Summaries carry started_by and continues the same way. Launchers' telemetry reports decide no relation. Grant keys read summaries only, without family data; prompt_id and collection require member authority. Turn locator repair answers turn_locator_building with retryable true. Continue a turn with collection and its matching cursors value; a collection answers {rows,cursor}. A turn or collection can include skippedRecords for record kinds this version does not recognize. Each entry gives {kind:"unknown",text,owner,page,position}, with the original kind in text and a zero-based position on the page. Lists take limit 1–${MAX_PAGE} (default 20). Example: {"op":"get","id":"session-id","prompt_id":"prompt-id"}.`,
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    },
    "cortex": {
      "guidance": "Use when continuing related work or recovering recent implementation context. Use get with id to list turns, then get with id and prompt_id to read one bounded turn. Continue with collection and cursor.",
      "priority": 40
    },
    "inputSchema": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "list",
            "get"
          ],
          "description": "Operation (default: \"list\")"
        },
        "id": {
          "type": "string",
          "description": "Session id required for op: \"get\"."
        },
        "prompt_id": { "type": "string", "description": "For get: open this prompt in session id. Omit to list turns." },
        "collection": { "type": "string", "enum": [...TURN_COLLECTIONS, FAMILY_COLLECTION], "description": "For get with prompt_id: read a turn collection, passing its matching cursor from the turn or preceding collection page. For get without prompt_id: family reads the session's family." },
        "of": { "type": "string", "description": "For get with collection family: list the direct children of this session, the one read, one on its chain or the one it continues; default the session read." },
        "cursor": { "type": "string", "minLength": 1, "description": "For list: returned cursor, same filters. For get without prompt_id: turns.cursor. For get with prompt_id: requires collection and its matching cursor. For collection family: the family's cursor, with the same id and of. Omit for the first page." },
        "plan": {
          "type": "string",
          "description": "Filter to the session linked to this plan id"
        },
        "branch": {
          "type": "string",
          "description": "Exact git branch name for the session list"
        },
        "user": {
          "type": "string",
          "description": "Filter sessions by user"
        },
        "since": {
          "type": "string",
          "description": "ISO timestamp — entries after this date"
        },
        "status": {
          "type": "string",
          "description": "Filter by session status (e.g., active, completed)"
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": MAX_PAGE,
          "description": `Max list results or turns, 1–${MAX_PAGE} (default: 20).`
        },
        [PROJECT_PIVOT]: {
          "type": "string",
          "description": PROJECT_DESCRIPTION
        }
      }
    }
  },
  {
    "name": "myco_skills",
    "description": "List and inspect skills. op: \"list\" (default) lists them; op: \"get\" returns one with where its body ships. An access key gets the body of the \"myco\" skill, the guide to using these tools well. A Deployment serves the skills that ship with Myco.",
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    },
    "inputSchema": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "list",
            "get"
          ],
          "description": "Operation (default: \"list\")"
        },
        "id": {
          "type": "string",
          "description": "Skill name, or a generated record id, for op: \"get\""
        },
        "status": {
          "type": "string",
          "description": "Filter by status: active, stale, retired. Generated records only; a Deployment refuses it."
        },
        "limit": {
          "type": "number",
          "description": "Max results (default: 50)"
        },
        [PROJECT_PIVOT]: {
          "type": "string",
          "description": PROJECT_DESCRIPTION
        }
      }
    }
  },
  {
    retiredArguments: {
      search: searchInstead(),
      offset: (input) => ({ actual: 'offset paging is retired: a list continues by the cursor its last page answered', next: { tool: 'myco_spores', ...listFilters(input), op: 'list', cursor: '<cursor from the last page>' } }),
    },
    "name": "myco_spores",
    destructiveOps: ['erase'],
    argumentsOf: { retrieval_question_add: ['question', 'answer_type', 'answer_id', 'answer_section'], retrieval_question_remove: ['question_id'] },
    inputRepair: 'Correct the named argument and call myco_spores again with the required fields for that op.',
    "description": `Manage durable knowledge spores. op: \"list\" returns one page of spores, newest first, by status, type or agent, with has_more and the cursor of the next page; a list by status and type alone also carries total. origin (\"curated\" or \"saved\") and min_sources (1 or ${MAX_MIN_SOURCES}) narrow it by how spores came to be, with status and type, and carry total: {\"op\":\"list\",\"origin\":\"curated\",\"min_sources\":2}. Each listed spore carries embedded (1 when its current text holds a vector search by meaning can find, else 0), origin (\"curated\" when a consolidation wrote it from other spores, else \"saved\"), sources (how many spores it was written from) and superseded_by (what replaced it; empty while it is current). To find spores by what they say, call myco_search with type \"spore\". op: \"get\" retrieves one spore by id. op: \"save\" records a new decision, gotcha, bug fix, discovery, or trade-off. A save answers near_matches, the closest active spores, each with its id, revision, observation_type and agent_line, and same_lesson when a decision model compared the two: read one marked true first, and when it does hold the same lesson, supersede it with the new id; when none does, the save is complete. near_matches_incomplete true says that a search for them failed: search for the lesson yourself. op: \"supersede\" marks an old spore as replaced by a newer one. op: \"consolidate\" merges related spores into one comprehensive wisdom note. op: \"obsolete\" retires a spore that is no longer relevant with no replacement (e.g. a dropped feature); requires a reason. op: \"erase\" is for an administrator, when a person asks for it because a spore holds a secret: it clears the spore's text, one line, context, tags, file path, properties and content hash for good, with the reasons in its own history and what a curation decision kept of its text, and removes it from search. It does not change the explanation of a curation decision it took part in or the reasons recorded about other spores: these can quote it, with secrets Myco recognises masked, so a secret that is a plain word can remain; erase the spores that came from that decision too. A curation it took part in can no longer be undone, and restoring a backup made before the erase can bring the text back. It keeps its id, type, author, source, creation date and links, and an active spore becomes obsolete. An erased spore takes no further change. It requires id and expect_revision from a get, and answers not_erased: what can still hold the text, the ids of the spores and session it can name (more is true when the spores merged from it or written to replace it are more than it names) and how to remove it there. Save and consolidate require agent_line, normalized to one nonempty line of at most ${AGENT_LINE_MAX_CHARS} characters and carrying no code notation; its field says how to write one. ${AGENT_LINE_NOTATION_RULES} op: "retrieval_question_add" keeps a question this project's search should answer, with the spore or plan section that answers it: question, 1 to ${SEARCH_QUERY_MAX_CHARS} characters, answer_type, answer_id, and answer_section for a plan that has headings. Adding a question already kept gives it the new answer; a project keeps up to ${SEARCH_QUESTION_LIMIT}. op: "retrieval_question_remove" removes one by question_id. op: "retrieval_check_now" asks for the check of these questions now, or joins the one under way. Read the questions and the result with myco_cortex op "retrieval_check". Member writes require project. Pass the current session_id when there is one; writes are accepted without it. Optional PR/commit provenance uses provenance_kind and provenance_ref. Member save example: {"op":"save","project":"<project id>","session_id":"<current session id>","type":"gotcha","content":"Delivery requires the outbox lease.","agent_line":"When delivery stalls, check the outbox lease before retrying."}`,
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": true,
      "idempotentHint": false,
      "openWorldHint": false
    },
    "cortex": {
      "guidance": "Use op: \"save\" to capture durable decisions, gotchas, discoveries, or bug fixes. Use op: \"get\" for full spore content by id. Retire stale knowledge yourself rather than leaving it for the Myco agent: op: \"supersede\" when a newer spore replaces it, op: \"consolidate\" to merge several into one wisdom note, and op: \"obsolete\" (with a reason) when it is simply no longer relevant and has no replacement. When search missed a note you know answers a question, keep the question with op: \"retrieval_question_add\".",
      "priority": 90
    },
    "inputSchema": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "list",
            "get",
            "save",
            "supersede",
            "consolidate",
            "obsolete",
            "erase",
            "retrieval_check_now",
            "retrieval_question_add",
            "retrieval_question_remove"
          ],
          "description": "Operation (default: \"list\")"
        },
        "id": {
          "type": "string",
          "description": "Spore id for op: \"get\", the spore to retire for op: \"obsolete\", or the spore to erase for op: \"erase\""
        },
        "content": {
          "type": "string",
          "description": "Observation content for op: \"save\""
        },
        "type": {
          "type": "string",
          "enum": OBSERVATION_TYPES,
          "description": `Observation type for op: "save": ${OBSERVATION_TYPES.join(', ')}`
        },
        "observation_type": {
          "type": "string",
          "enum": OBSERVATION_TYPES,
          "description": `Observation type filter for op: "list" or consolidated note type for op: "consolidate": ${OBSERVATION_TYPES.join(', ')}`
        },
        "status": {
          "type": "string",
          "enum": [
            "active",
            "superseded",
            "consolidated",
            "obsolete",
            "all"
          ],
          "description": "Filter by status for op: \"list\""
        },
        "agent_id": {
          "type": "string",
          "description": "Filter op: \"list\" by agent id"
        },
        "origin": {
          "type": "string",
          "enum": SPORE_ORIGINS,
          "description": "Filter op: \"list\" by how spores came to be: \"curated\" (written by curation or a consolidation) or \"saved\" (saved as they are). Combines with status and observation_type, not agent_id; the page carries total. Example: {\"op\":\"list\",\"origin\":\"curated\",\"status\":\"active\"}"
        },
        "min_sources": {
          "type": "integer",
          "minimum": 1,
          "maximum": MAX_MIN_SOURCES,
          "description": `Filter op: \"list\" to spores written from at least this many spores: 1 or ${MAX_MIN_SOURCES} (${MAX_MIN_SOURCES} lists spores merged from more than one); implies origin \"curated\". Example: {\"op\":\"list\",\"min_sources\":2}`
        },
        "limit": {
          "type": "number",
          "description": `Max results for op: \"list\" (default ${DEFAULT_SPORE_LIMIT}, at most ${MAX_SPORE_LIMIT})`
        },
        "cursor": {
          "type": "string",
          "description": "For op: \"list\": the cursor an earlier list answered; the list continues after it. Example: {\"op\":\"list\",\"status\":\"active\",\"cursor\":\"1762300000000:3f0c\"}"
        },
        "old_spore_id": {
          "type": "string",
          "description": "ID of the outdated spore for op: \"supersede\""
        },
        "new_spore_id": {
          "type": "string",
          "description": "ID of the replacement spore for op: \"supersede\": an existing active spore other than the source."
        },
        "expect_status": {
          "type": "string",
          "enum": ["active", "superseded", "consolidated", "obsolete"],
          "description": "Expected source status; defaults to active. Members may explicitly re-resolve a terminal spore."
        },
        "expect_revision": {
          "type": "integer",
          "description": "Expected source revision for supersede, obsolete or erase. Optional for members; required for runs and for erase. Binds the edit to the revision read."
        },
        "source_spore_ids": {
          "type": "array",
          "items": {
            "type": ["object", "string"],
            "properties": { "id": { "type": "string" }, "revision": { "type": "integer" } },
            "required": ["id"],
            "additionalProperties": false
          },
          "description": `Sources to consolidate as ids or {id, revision?}. Every source moves together or none does. A source no longer active or past the supplied revision refuses with stale and saves nothing; reread it with get before deciding again.`
        },
        "consolidated_content": {
          "type": "string",
          "description": "Merged content for op: \"consolidate\" — synthesize, do not just concatenate"
        },
        "reason": {
          "type": "string",
          "description": "Reason for op: \"supersede\", \"consolidate\", or \"obsolete\" (required for \"obsolete\")"
        },
        "session_id": {
          "type": "string",
          "description": "Pass the current session id from Session:: when there is one. Optional on member spore writes: a write is accepted without it."
        },
        "prompt_id": {
          "type": "string",
          "description": "Optional captured prompt in the permitted session; never stored on a new spore."
        },
        "tags": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Tags for discoverability — component names, technologies, concepts"
        },
        "agent_line": {
          "type": "string",
          minLength: 1, maxLength: AGENT_LINE_MAX_CHARS,
          "description": `For op: "save" and "consolidate". ${AGENT_LINE_RULE} ${AGENT_LINE_NOTATION_RULES} Rendered in place of the body wherever the spore is served, so it stands alone. Shorten or reword a refused line, keeping any path, flag or symbol in content, and call the same op again. For consolidate, retain the same sources.`
        },
        "provenance_kind": {
          "type": "string",
          "enum": [
            "pr",
            "commit"
          ],
          "description": "What a write with no session cites instead, on any of op: \"save\", \"supersede\", \"consolidate\" and \"obsolete\". Give with provenance_ref."
        },
        "provenance_ref": {
          "type": "string",
          "description": "The pull request URL for provenance_kind: \"pr\", or the commit sha for \"commit\". Give with provenance_kind."
        },
        "question": {
          "type": "string",
          "minLength": 1,
          "maxLength": SEARCH_QUERY_MAX_CHARS,
          "description": `For op: "retrieval_question_add": the question as a person would type it, 1 to ${SEARCH_QUERY_MAX_CHARS} characters.`
        },
        "answer_type": {
          "type": "string",
          "enum": [...searchAnswerKind.values],
          "description": "For op: \"retrieval_question_add\": what answers the question."
        },
        "answer_id": {
          "type": "string",
          "minLength": 1,
          "description": "For op: \"retrieval_question_add\": the id of the spore or plan, as myco_search returns it."
        },
        "answer_section": {
          "type": "string",
          "minLength": 1,
          "description": "For op: \"retrieval_question_add\" with a plan that has headings: the section's heading, as myco_search returns it in section.heading."
        },
        "question_id": {
          "type": "string",
          "minLength": 1,
          "description": "For op: \"retrieval_question_remove\": the question's id, as retrieval_check returns it."
        },
        [PROJECT_PIVOT]: {
          "type": "string",
          "description": PROJECT_DESCRIPTION
        }
      }
    }
  },
  {
    "name": "myco_outcomes",
    "description": "Record and read what a session created. op: \"report\" records a pull request, issue, tag, release or deploy you created in this session: its kind, its own id, its https URL and the session_id from your Session:: line. Reporting the same one again changes nothing. op: \"list\" (default) returns what a session reported, oldest first.",
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    },
    "cortex": {
      "guidance": "Use op: \"report\" right after you create a pull request, issue, tag, release or deploy in this session, once for each, with its own id and URL. Use op: \"list\" to see what a session reported.",
      "priority": 55
    },
    "inputSchema": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "list",
            "report"
          ],
          "description": "Operation (default: \"list\")"
        },
        "session_id": {
          "type": "string",
          "description": "The session: for op: \"report\", your own, from the Session:: line; for op: \"list\", the session to read"
        },
        "kind": {
          "type": "string",
          "enum": [...ARTIFACT_KINDS],
          "description": "For op: \"report\": what you created — pr (pull request), issue, tag, release or deploy"
        },
        "artifact_id": {
          "type": "string",
          "description": "For op: \"report\": its own id — a pull request or issue number, a tag name, a release or deploy id"
        },
        "url": {
          "type": "string",
          "description": "For op: \"report\": its https URL"
        },
        "cursor": {
          "type": "string",
          "description": "For op: \"list\": the cursor an earlier answer returned; the answer then continues after it"
        },
        "limit": {
          "type": "number",
          "description": "Max results for op: \"list\" (default: 50)"
        },
        [PROJECT_PIVOT]: {
          "type": "string",
          "description": PROJECT_DESCRIPTION
        }
      }
    }
  },
  {
    "name": "myco_agent",
    "description": `Read agent run history. runs (default) returns {ok,op,data:{runs,cursor}}, filtered by task and agent_id; pass cursor with the same filters for older pages. limit is 1–${MAX_PAGE} (default 50). run requires id and returns the run, phases, bounded reports, reports_has_more, bounded refusals, refusals_has_more and outcome_evidence. Example: {"op":"runs","task":"extract-curate","limit":20}.`,
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    },
    "cortex": {
      "guidance": "Use op: \"run\" with your run id to check token budget, cost, reasoning level, or failure details. Use op: \"runs\" to browse recent runs for a task.",
      "priority": 85
    },
    "inputSchema": {
      "type": "object",
      "properties": {
        "op": {
          "type": "string",
          "enum": [
            "runs",
            "run"
          ],
          "description": "Operation (default: \"runs\")"
        },
        "id": {
          "type": "string",
          "description": "Required for op: \"run\" — the run id"
        },
        "task": {
          "type": "string",
          "description": "Filter op: \"runs\" by task name"
        },
        "agent_id": {
          "type": "string",
          "description": "Filter op: \"runs\" by agent id"
        },
        "cursor": { "type": "string", "minLength": 1, "description": "For runs: the cursor of the preceding answer, with the same task and agent_id filters. Omit for the first page." },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": MAX_PAGE,
          "description": `Max results for runs, 1–${MAX_PAGE} (default: 50).`
        },
        [PROJECT_PIVOT]: {
          "type": "string",
          "description": PROJECT_DESCRIPTION
        }
      }
    }
  }
];

export const TOOL_DEFINITIONS: readonly ServedToolDefinition[] = definitions.map((definition) => {
  if (definition.name !== 'myco_spores') return definition;
  const properties = { ...definition.inputSchema.properties };
  const characterBounds = { ...OPTIONAL_TEXT_BOUNDS, type: MAX_SPORE_ID_CHARS };
  for (const [field, maxLength] of Object.entries(characterBounds))
    if (properties[field] !== undefined)
      properties[field] = {
        ...properties[field],
        minLength: 1,
        maxLength,
        description: `${properties[field].description ?? ''} Nonempty text, at most ${maxLength} characters.`,
      };
  const byteBounds = {
    content: MAX_SPORE_CONTENT_BYTES,
    consolidated_content: MAX_SPORE_CONTENT_BYTES,
    provenance_ref: PROVENANCE_REF_MAX,
  };
  for (const [field, maxBytes] of Object.entries(byteBounds))
    properties[field] = {
      ...properties[field],
      minLength: 1,
      description: `${properties[field]?.description ?? ''} Nonempty text, at most ${maxBytes} UTF-8 bytes.`,
    };
  properties.tags = {
    ...properties.tags,
    description: `${properties.tags?.description ?? ''} Serialized tags: at most ${MAX_SPORE_TAG_CHARS} characters.`,
  };
  properties.provenance_ref = {
    ...properties.provenance_ref,
    description: `${properties.provenance_ref?.description ?? ''} For pr: an https URL; for commit: ${COMMIT_REF_MIN_CHARS}–${COMMIT_REF_MAX_CHARS} hexadecimal characters.`,
  };
  return { ...definition, inputSchema: { ...definition.inputSchema, properties } };
});

/** The definition of a served tool by name, or undefined. */
export function definitionOf(name: string): ToolDefinition | undefined {
  return TOOL_DEFINITIONS.find((d) => d.name === name);
}
