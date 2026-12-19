import type { ParityTarget } from '../harness.ts';
import type { Persona, PersonaName } from './personas.ts';
import { STATE_KEY, type Deployment, type Held } from './worlds.ts';

/** What a request is made of: the Project it names, the records it names, who sends it, and the Deployment's own ids. */
export interface Asked { target: ParityTarget; project: string; held: Held; persona: Persona; at: Deployment; now: number }

/** One request of a case. What a route's path takes by name is filled in; the rest is said here. */
type Named = Record<string, string | undefined> | undefined;
export interface Ask { path?: Named; query?: Named; body?: unknown; bytes?: Uint8Array<ArrayBuffer>; headers?: Record<string, string>;
  /** Begins a sign-in first, and brings back the state the server planted. */
  signsIn?: true; args?: Record<string, unknown>;
  /** What a kind of caller is told that may never send this request, though it may send the others of its case. */
  refuses?: { persona: PersonaName; with: string } }

const KEYS_FILTER_BY_NO_IDENTITY = { persona: 'access key', with: 'identity filters are not available' } as const;
const KEYS_READ_SUMMARIES = { persona: 'access key', with: 'grant keys may read session summaries only' } as const;

/** A value for every parameter a route's path names. A route with a parameter that is not here fails by that name. */
export const PATH_VALUES: Record<string, (asked: Asked) => string> = {
  projectId: ({ project }) => project,
  sessionId: ({ held }) => held.sessions[0]!,
  promptId: ({ held }) => held.prompts[0]!,
  planKey: ({ held }) => held.plans[0]!,
  sporeId: ({ held }) => held.spores[0]!,
  runId: ({ held }) => held.runs.finished,
  unitId: ({ held }) => held.unit.id,
  grantId: ({ held }) => held.grant.id,
  key: ({ held, persona, target }) => held.projectId === target.projectId ? persona.own.blobKey : held.blobKey,
  kind: () => 'attachment',
  child: () => 'plans',
  id: ({ persona }) => persona.own.tokenId,
  memberId: ({ persona }) => persona.own.memberId,
  machineId: ({ persona }) => persona.own.machineId,
  rootKey: ({ persona }) => persona.own.rootKey,
  runnerId: ({ at }) => at.runnerId,
  keyId: ({ at }) => at.telemetryKeyId,
  backupId: ({ at }) => at.backupId,
  restoreId: ({ at }) => at.restoreId,
  jobId: ({ at }) => at.rereadJobId,
  installationId: ({ at }) => at.installationId,
  accountId: ({ at }) => at.accountId,
  switchId: ({ at }) => at.switchId,
  capability: () => 'canopy',
  leaf: () => 'agent.limits.concurrent_runs',
  name: () => 'openai',
  check: () => 'integrity',
  agentId: () => 'agent_walk',
  sha256: () => '',
};

const DAY = 86_400_000;
/** A window that holds every world's records and ends where a UTC day does, so it is the same window at each recording. */
const everything = (now: number) => ({ since: String(Math.floor(now / DAY) * DAY - 89 * DAY), until: String(Math.floor(now / DAY) * DAY + DAY) });

/** Questions recall is asked. One that stands beside another Project's record names no word of it: a word changes what is near the question. */
const questions = ({ held, project }: Asked): string[] => [`What does the ${held.projectId === project ? held.word : 'delivery'} queue wait for when delivery stalls?`, 'What does the queue wait for when delivery stalls?'];
/** The session a recall is for: each ask has its own, and one about another Project's record names that session. */
const sessionOf = ({ held, project }: Asked): string => held.projectId === project ? crypto.randomUUID() : held.sessions[0]!;

type Reads = Record<string, (asked: Asked) => Ask[]>;

/** What each read asks beside its path: a route not named here is asked as its path stands, and once more for a page of two. */
export const ROUTE_ASKS: Reads = {
  'GET /api/projects/{projectId}/search': ({ held, now }) => [
    { query: { q: held.word, mode: 'fts' } }, { query: { q: held.word, mode: 'fts', limit: '2' } }, { query: { q: held.word, mode: 'fts', match: 'all', order: 'time', type: 'spore', limit: '3' } },
    { query: { q: 'delivery lease', limit: '3' } }, { query: { q: held.word, mode: 'fts', type: 'session', session_id: held.sessions[0]! } }, { query: { q: held.word, mode: 'fts', status: 'all', since: String(Math.floor(now / 1000) - 5_000_000) } }],
  'GET /api/search': ({ held }) => [
    { query: { q: 'delivery lease', mode: 'fts' } }, { query: { q: 'delivery lease', mode: 'fts', limit: '2' } }, { query: { q: 'delivery', mode: 'fts', match: 'all', order: 'time', type: 'spore', limit: '3' } }, { query: { q: 'lease queue' } },
    { query: { q: held.word, mode: 'fts', type: 'plan' } }],
  'GET /api/projects/{projectId}/sessions': ({ held }) => [{}, { query: { limit: '2' } }, { query: { state: 'ended', branch: `${held.word}-branch`, limit: '2' } }, { query: { state: 'open' } }],
  'GET /api/sessions': ({ now }) => [{}, { query: { limit: '2' } }, { query: { state: 'ended', ...everything(now) } }, { query: { agent: 'codex' } }, { query: { state: 'open' } }],
  'GET /api/projects/{projectId}/sessions/{sessionId}/{child}': ({ held }) => [
    ...['plans', 'attachments', 'unplaced', 'unplaced-records', 'context-injections'].map(child => ({ path: { child } })), { path: { child: 'plans' }, query: { status: 'active' } }, { path: { sessionId: held.sessions[1]!, child: 'plans' } }],
  'GET /api/projects/{projectId}/sessions/{sessionId}/family': ({ held }) => [{}, { query: { limit: '1' } }, { path: { sessionId: held.sessions[1]! } }, { path: { sessionId: held.sessions[1]! }, query: { of: held.sessions[0]! } }],
  'GET /api/projects/{projectId}/sessions/{sessionId}/invocations': ({ held }) => [{ path: { sessionId: held.sessions[1]! } }, {}],
  'GET /api/projects/{projectId}/sessions/{sessionId}/transcript': ({ held, persona, target }) => [{ path: { sessionId: held.projectId === target.projectId ? persona.own.transcriptSession : held.transcriptSession } }],
  'GET /api/projects/{projectId}/sessions/{sessionId}/deletion': ({ held }) => [{ path: { sessionId: held.deletedSession } }],
  'GET /api/projects/{projectId}/sessions/{sessionId}/turns/{promptId}/tool-calls': () => [{}, { query: { limit: '1' } }],
  'GET /api/projects/{projectId}/processed/{kind}/{id}': ({ held }) => [
    { path: { kind: 'attachment', id: held.attachmentId } }, { path: { kind: 'prompt', id: held.prompts[0]! }, query: held.promptAt }, { path: { kind: 'plan', id: held.plans[0]! } }],
  'GET /api/projects/{projectId}/spores': ({ held, now }) => [{}, { query: { limit: '2' } }, { query: { status: 'all' } }, { query: { type: 'gotcha', session: held.sessions[0]!, ...everything(now) } }],
  'GET /api/spores': ({ now }) => [{}, { query: { limit: '2' } }, { query: { status: 'consolidated', ...everything(now) } }, { query: { type: 'gotcha' } }],
  'GET /api/projects/{projectId}/spores/{sporeId}': ({ held }) => [{}, { path: { sporeId: held.unit.sporeId } }],
  'GET /api/projects/{projectId}/spores/{sporeId}/curation': ({ held }) => [{ path: { sporeId: held.unit.sporeId } }],
  'GET /api/projects/{projectId}/curation/answers/{runId}': ({ held }) => [{ path: { runId: held.curationRun } }],
  'GET /api/projects/{projectId}/plans': () => [{}, { query: { limit: '2' } }, { query: { status: 'active' } }],
  'GET /api/plans': ({ now }) => [{}, { query: { limit: '2' } }, { query: { status: 'active', since: everything(now).since } }],
  'GET /api/projects/{projectId}/runs': ({ now }) => [{}, { query: { limit: '2' } }, { query: { task: 'title-summary', ...everything(now) } }, { query: { status: 'failed' } }],
  'GET /api/projects/{projectId}/runs/{runId}': ({ held }) => Object.values(held.runs).map(runId => ({ path: { runId } })),
  'GET /api/projects/{projectId}/release-states': () => [{ query: { namespace: 'session' } }, { query: { namespace: 'session', limit: '2' } }],
  'GET /api/runs/hours': () => [{ query: { window: 'week' } }, { query: { window: 'day' } }],
  'GET /api/runs/finished': () => [{ query: { window: 'week' } }, { query: { window: 'week', limit: '2' } }, { query: { window: 'week', task: 'title-summary', outcome: 'failed' } }, { query: { window: 'day', noRunner: '1' } }],
  'GET /api/work': ({ now }) => [{ query: { since: String(Math.floor(now / DAY) * DAY - 6 * DAY), until: String(Math.floor(now / DAY) * DAY + DAY) } }, { query: { since: String(Math.floor(now / DAY) * DAY), until: String(Math.floor(now / DAY) * DAY + DAY), timeline: 'today' } }],
  'GET /api/tasks/start': () => [{ query: { task: 'curate-plans' } }, { query: { task: 'extract-curate' } }],
  'GET /api/kpis': () => [{ query: { window: 'all' } }, { query: { window: '7' } }],
  'GET /api/placement/unresolved': () => [{ query: { source: 'sessions' } }],
  'POST /import/legacy-history': ({ held }) => [{ body: { eventGroups: [[held.eventId]], sessions: [held.importedSession, held.sessions[0]], projectState: true } }],
  'POST /spores/list': () => [{ body: {} }, { body: { status: 'all', limit: 7 } }],
  'POST /spores/get': ({ held }) => [{ body: { id: held.spores[0] } }],
  'POST /context/prompt': asked => questions(asked)
    .map(text => ({ body: { sessionId: sessionOf(asked), promptId: crypto.randomUUID(), text } })),
  'POST /context/session': asked => [{ body: { preview: true, kind: 'start' } }, ...['start', 'subagent'].map(kind => ({ body: { kind, sessionId: sessionOf(asked) } }))],
  'GET /auth/callback': () => [{ signsIn: true, query: { code: '820000001' } }],
  'GET /auth/github-app/installed': ({ at }) => [{ query: { installation_id: at.installationId } }],
  'POST /members/projects/by-remote': ({ held }) => [{ body: { remote: held.remote } }],
  'GET /api/memberships': ({ persona }) => [{}, { query: { limit: '2' } }, { query: { member: persona.own.memberId } }],
};

/** A page shorter than any world's notes, so each such list is followed over several. */
const PAGE = 7;
/** What each tool read is asked with, beside its Project and operation. */
export const TOOL_ASKS: Reads = {
  myco_search: ({ held, now }) => [
    { args: { query: held.word, mode: 'fts' } }, { args: { query: held.word, mode: 'fts', limit: PAGE } }, { args: { query: 'delivery lease' } }, { args: { query: 'delivery', mode: 'fts', match: 'all', order: 'time', type: 'spore', limit: PAGE } },
    { args: { query: 'lease', mode: 'fts', status: 'all', observation_type: 'gotcha', session_id: held.sessions[0], agent: 'claude-code', branch: `${held.word}-branch`, since: Math.floor(now / 1000) - 8_000_000, until: Math.floor(now / 1000) + 86_400 } },
    { args: { query: 'delivery', mode: 'fts', release_state: 'unknown', release_confidence: 'low' } }],
  'myco_cortex instructions': () => [{}],
  'myco_cortex canopy_map': () => [{}],
  'myco_cortex prompt_preview': asked => questions(asked).map(prompt => ({ args: { prompt } })),
  'myco_cortex projects_activity': () => [{}],
  'myco_cortex storage': () => [{}],
  'myco_cortex decision_models': () => [{}],
  'myco_plans list': ({ held }) => [{}, { args: { limit: 2 } }, { args: { status: 'all', session: held.sessions[0] } }],
  'myco_plans get': ({ held }) => [{ args: { id: held.plans[1] } }],
  'myco_sessions list': ({ held, now }) => [{}, { args: { limit: 2 } }, { args: { branch: `${held.word}-branch`, status: 'completed', since: new Date(now - 80 * DAY).toISOString(), plan: held.plans[0] } }, { args: { user: 'parity', limit: 2 }, refuses: KEYS_FILTER_BY_NO_IDENTITY }],
  'myco_sessions get': ({ held }) => [
    { args: { id: held.sessions[0] } }, ...[{ id: held.sessions[0], prompt_id: held.prompts[0] }, { id: held.sessions[0], collection: 'family', limit: 2 }, { id: held.sessions[1], collection: 'family', of: held.sessions[0] },
      ...['responses', 'attachments', 'plans', 'children', 'answers'].map(collection => ({ id: held.sessions[0], prompt_id: held.prompts[0], collection }))].map(args => ({ args, refuses: KEYS_READ_SUMMARIES }))],
  'myco_skills list': () => [{}, { args: { limit: 2 } }],
  'myco_skills get': () => [{ args: { id: 'myco' } }],
  'myco_spores list': () => [{}, { args: { limit: PAGE } }, { args: { status: 'all', observation_type: 'gotcha' } }, { args: { agent_id: 'user' }, refuses: KEYS_FILTER_BY_NO_IDENTITY }, { args: { origin: 'curated', min_sources: 1 } }, { args: { origin: 'saved' } }],
  'myco_spores get': ({ held }) => [{ args: { id: held.spores[0] } }, { args: { id: held.unit.sporeId } }],
  'myco_outcomes list': ({ held }) => [{ args: { session_id: held.sessions[0] } }, { args: { session_id: held.sessions[0], limit: 1 } }],
  'myco_agent runs': () => [{}, { args: { limit: 2 } }, { args: { task: 'title-summary', agent_id: 'myco-agent' } }],
  'myco_agent run': ({ held }) => [{ args: { id: held.runs.finished } }, { args: { id: held.runs.failed } }],
  'myco_run state_get': () => [{ args: { key: STATE_KEY } }, { args: { key: STATE_KEY, offset: 0 } }],
  'myco_run_spores list': () => [{}, { args: { limit: PAGE } }, { args: { status: 'all', observation_type: 'gotcha' } }],
  'myco_run_spores get': ({ held }) => [{ args: { id: held.spores[0], max_chars: 200 } }],
  'myco_run_sessions list': () => [{}, { args: { limit: 2 } }],
  'myco_run_sessions material': () => [{}],
  'myco_run_map get': () => [{}],
  'myco_run_cards material': () => [{ args: { page: 1 } }],
  'myco_run_cards get': ({ held }) => [{ args: { turn_key: held.work?.cardTurn ?? held.prompts[0] } }],
  'myco_run_learning material': () => [{ args: { page: 1 } }],
  'myco_run_learning get': ({ held }) => [{ args: { turn_key: held.work?.learnedTurn ?? held.prompts[0] } }],
};

/** Arguments no request gives a value to, with why. */
export const NOT_ASKED: Record<string, string> = {
  'myco_plans.source_path': 'a plan is saved under a key or a path, and the walk saves its own under a key',
  'myco_run_learning.revision': 'a later page of material, which the walk holds on one page',
  'myco_skills.status': 'a filter of generated records, which a Deployment refuses',
};
