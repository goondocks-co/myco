import { count } from '@goondocks/myco-shared/count-words';
import { runStatus, type RunStatus } from '@goondocks/myco-shared/vocabulary';
/**
 * The retained read verbs for a joined project — `search`, `vectors`,
 * `session` and `stats` — answered by the Deployment.
 *
 * Each verb is a presentation over the served MCP tools (`myco_search`,
 * `myco_sessions`, `myco_cortex`, `myco_agent`) called on the Deployment's
 * `/mcp` with the member credential, the same chokepoint an agent's tool call
 * reaches, so a person and an agent asking the same question get the same
 * answer. `stats` also reads the Deployment's health — schema and the transcript
 * retention window, and for an administrator the bytes this credential stored and
 * storage — from the member route `POST /members/status`, which no MCP tool serves. Nothing here opens a vault, a database or the local
 * daemon.
 *
 * Routing and the credential, its renewal included, are the member verbs'
 * shared reader's (`cli/deployment-reader.ts`).
 */
import * as z from 'zod/mini';
import { label } from '@goondocks/myco-shared/contract';
import { receivedSearch } from '@goondocks/myco-shared/search-contract';
import type { SearchInput } from '@goondocks/myco-shared/search-types';
import { CONTENT_SNIPPET_CHARS } from '../constants.js';
import { withoutCredentialFlag } from '../mcp/deployment-upstream.js';
import type { CredentialSource } from '../member/constants.js';
import { membershipProblem, openDeployment, ROUTE_MISSING, type DeploymentHandle, type MemberVerbDeps } from './deployment-reader.js';
import type { MemberReadVerb } from './member-verbs.js';
import { exchangeWords, OUTSIDE_SESSION_WORDS, type FamilySession, type RelatedSession, type SessionFamily } from '@goondocks/myco-shared/session-family';

export { MEMBER_READ_VERBS, isMemberReadVerb, type MemberReadVerb } from './member-verbs.js';

/** Results a `search` shows. */
export const SEARCH_LIMIT = 10;
/** Results a `vectors` shows. */
export const VECTORS_LIMIT = 20;
/** Recent sessions a short session id is matched against. */
export const SESSION_PREFIX_WINDOW = 100;
/** Recent runs `stats` summarises. */
export const STATS_RUN_WINDOW = 20;
/** The member route that answers the Deployment's health: schema, the bytes this credential stored, the transcript retention window, and storage. */
export const STATUS_READ_PATH = '/members/status';

/** A tool answer that reports a failure in its body rather than as an error: `{ ok: false, error }`. */
function answeredFailure(value: unknown): string | null {
  if (value === null || typeof value !== 'object' || (value as { ok?: unknown }).ok !== false) return null;
  const error = (value as { error?: unknown }).error;
  return typeof error === 'string' ? error : 'the Deployment answered a failure';
}

type Out = (line: string) => void;

/** A tool's answer, or null with the failure written to stderr under the verb's name. */
async function readTool(reader: DeploymentHandle, verb: MemberReadVerb, err: Out, tool: string, args: Record<string, unknown>) {
  const outcome = await reader.call(tool, args);
  if (!outcome.ok) {
    err(`myco ${verb}: ${reader.serverUrl} did not answer ${tool} (${outcome.error.code}): ${outcome.error.message}`);
    return null;
  }
  const failed = answeredFailure(outcome.value);
  if (failed !== null) {
    err(`myco ${verb}: ${reader.serverUrl} answered ${tool} with a failure: ${failed}`);
    return null;
  }
  return outcome;
}

async function ask(...args: Parameters<typeof readTool>) {
  const result = await readTool(...args);
  return result === null ? null : result.value;
}

const page = z.pick(receivedSearch.answer, { mode: true, provider_unavailable: true, fallback_reason: true });
const section = z.optional(z.pick(receivedSearch.section, { heading: true }));
const rankedHit = z.extend(z.pick(receivedSearch.hit, { id: true, type: true, title: true }), { section });
const searchHit = z.extend(rankedHit, { preview: receivedSearch.hit.shape.preview });
const searchPage = z.extend(page, { hits: z.array(searchHit) });
const vectorsPage = z.extend(page, { hits: z.array(rankedHit) });

async function askSearch<S extends z.ZodMiniObject>(reader: DeploymentHandle, verb: 'search' | 'vectors', err: Out, input: SearchInput, schema: S) {
  const result = await readTool(reader, verb, err, 'myco_search', input);
  if (result === null) return null;
  const answer = z.safeParse(schema, result.value);
  if (answer.success) return answer.data;
  const field = answer.error.issues[0]?.path.join('.') || 'answer';
  err(`myco ${verb}: ${reader.serverUrl} answered in a form this version does not read at ${field}. Update this machine with myco update or the server with myco server update.`);
  return null;
}

const iso = (ms: number | null | undefined): string => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : 'never');

const sourceLine = (reader: DeploymentHandle): string => `Deployment: ${reader.serverUrl}  project: ${reader.projectId}`;

function sectionLabel(hit: z.infer<typeof rankedHit>) {
  if (!hit.section) return '';
  const suffix = ` / ${hit.section.heading}`;
  return ` ${hit.title}${hit.title.endsWith(suffix) ? '' : suffix} [${hit.id}]`;
}

async function runSearch(reader: DeploymentHandle, query: string, out: Out, err: Out): Promise<boolean> {
  const answer = await askSearch(reader, 'search', err, { query, limit: SEARCH_LIMIT }, searchPage);
  if (answer === null) return false;
  out(`=== Search: "${query}" ===`);
  out(sourceLine(reader));
  const fallback = typeof answer.fallback_reason === 'object' ? ` (${answer.fallback_reason.text})` : '';
  out(`Mode: ${label(answer.mode)}${fallback}${answer.provider_unavailable ? ' (semantic search unavailable on this Deployment)' : ''}`);
  if (answer.hits.length === 0) out('  (no results)');
  for (const hit of answer.hits) out(`  [${label(hit.type)}]${sectionLabel(hit)} ${(hit.preview || hit.title || '').slice(0, CONTENT_SNIPPET_CHARS)}`);
  return true;
}

async function runVectors(reader: DeploymentHandle, query: string, out: Out, err: Out): Promise<boolean> {
  const answer = await askSearch(reader, 'vectors', err, { query, mode: 'semantic', limit: VECTORS_LIMIT }, vectorsPage);
  if (answer === null) return false;
  if (typeof answer.mode !== 'string') {
    err(`myco vectors: ${reader.serverUrl} answered in mode ${answer.mode.text}. Run myco update and try again.`);
    return false;
  }
  if (answer.provider_unavailable) {
    const reason = typeof answer.fallback_reason === 'object' ? answer.fallback_reason.text : 'the Deployment has no embedding provider configured';
    err(`myco vectors: semantic search is unavailable on ${reader.serverUrl} — ${reason}`);
    return false;
  }
  if (answer.mode !== 'semantic') {
    err(`myco vectors: ${reader.serverUrl} used word search (${label(answer.fallback_reason ?? answer.mode)}); use myco search "${query}" for those results`);
    return false;
  }
  out(`Query: "${query}"`);
  out(sourceLine(reader));
  out('');
  if (answer.hits.length === 0) {
    out('(no results)');
    return true;
  }
  out('  Rank  Type       ID / Plan section');
  for (const [index, hit] of answer.hits.entries()) {
    const source = hit.section ? sectionLabel(hit).trimStart() : hit.id;
    out(`  ${String(index + 1).padStart(4)}  ${label(hit.type).padEnd(9)}  ${source}`);
  }
  return true;
}

interface SessionSummary {
  turnCount?: number;
  visibility?: { toolCalls: 'recorded' | 'not_visible' };
  id: string; status: string; title: string | null; branch: string | null; user: string | null; agent: string | null;
  started_at: number | null; ended_at: number | null; prompt_count: number; tool_count: number; summary: string;
}

interface SessionPage { sessions: SessionSummary[]; cursor: string | null }

/** A family session by its label and id, with its Project where that is another one. An older Deployment names none. */
const sessionWords = (session: FamilySession): string => `${session.label} (${session.sessionId}${session.projectName ? `, in ${session.projectName}` : ''})`;

/** The family's lines under a session's facts; none for a session with no relation and no sub-agent. */
function familyLines(family: SessionFamily): string[] {
  const named = (related: RelatedSession): string => {
    if (related.outside) return OUTSIDE_SESSION_WORDS;
    const found = [...family.chain.map((step) => step.session), ...(family.continued === null ? [] : [family.continued])]
      .find((session) => session.sessionId === related.sessionId && session.projectId === related.projectId);
    return found === undefined ? related.sessionId : sessionWords(found);
  };
  const lines: string[] = [];
  if (family.startedBy !== null) lines.push(`  Started by:   ${named(family.startedBy)}`);
  if (family.continues !== null) lines.push(`  Continues:    ${named(family.continues)}`);
  if (family.chain.length > 1 || family.chainEnd === 'loop' || family.chainEnd === 'depth') {
    const end = family.chainEnd === 'loop' ? '; they name each other, each shown once' : family.chainEnd === 'depth' ? '; more lead to these' : '';
    lines.push(`  Above it:     ${count(family.chain.length, 'session')}${end}`);
  }
  for (const child of family.children) lines.push(`  ${child.relation === 'started_by' ? 'Started:     ' : 'Continued by:'} ${sessionWords(child.session)}`);
  if (family.cursor !== null) lines.push('  …and more sessions after it');
  // An older Deployment does not tell what sessions exchanged.
  for (const met of family.workedWith?.rows ?? []) lines.push(`  Worked with:  ${sessionWords(met.session)}: ${exchangeWords(met.exchanges[0]!)}${met.exchanges.length > 1 ? `, and ${met.exchanges.length - 1} more` : ''}`);
  const threads = family.threads?.rows.length ?? 0;
  if (threads > 0) lines.push(`  Sub-agents:   ${threads}${family.threads?.more ? ' or more' : ''} inside it`);
  return lines.length === 0 ? [] : ['Family:', ...lines];
}

async function runSession(reader: DeploymentHandle, idOrLatest: string | undefined, out: Out, err: Out): Promise<boolean> {
  let id = idOrLatest;
  if (id === undefined || id === 'latest') {
    const latest = await ask(reader, 'session', err, 'myco_sessions', { op: 'list', limit: 1 }) as SessionPage | null;
    if (latest === null) return false;
    if (latest.sessions.length === 0) {
      out(sourceLine(reader));
      out('No sessions found');
      return true;
    }
    id = latest.sessions[0].id;
  }
  let outcome = await reader.call('myco_sessions', { op: 'get', id });
  if (outcome.ok && answeredFailure(outcome.value) !== null) {
    // A short id is matched against the recent sessions, and must name exactly one.
    const recent = await ask(reader, 'session', err, 'myco_sessions', { op: 'list', limit: SESSION_PREFIX_WINDOW }) as SessionPage | null;
    if (recent === null) return false;
    const prefix = id;
    const matches = recent.sessions.filter((s) => s.id.startsWith(prefix));
    if (matches.length !== 1) {
      err(matches.length === 0
        ? `myco session: no session ${prefix} on ${reader.serverUrl} for project ${reader.projectId}`
        : `myco session: ${prefix} names ${matches.length} sessions (${matches.map((s) => s.id).join(', ')}); give more of the id`);
      return false;
    }
    outcome = await reader.call('myco_sessions', { op: 'get', id: matches[0].id });
  }
  if (!outcome.ok) {
    err(`myco session: ${reader.serverUrl} did not answer myco_sessions (${outcome.error.code}): ${outcome.error.message}`);
    return false;
  }
  const failed = answeredFailure(outcome.value);
  if (failed !== null) {
    err(`myco session: ${reader.serverUrl} answered myco_sessions with a failure: ${failed}`);
    return false;
  }
  const s = outcome.value as SessionSummary;
  out(sourceLine(reader));
  out(`Session: ${s.id}`);
  out(`Status:  ${s.status}`);
  if (s.title) out(`Title:   ${s.title}`);
  if (s.agent) out(`Agent:   ${s.agent}`);
  if (s.branch) out(`Branch:  ${s.branch}`);
  if (s.user) out(`User:    ${s.user}`);
  out(`Started: ${iso(s.started_at)}`);
  if (s.ended_at) out(`Ended:   ${iso(s.ended_at)}`);
  out(`Prompts: ${s.prompt_count}`);
  if (s.turnCount !== undefined) out(`Turns:   ${s.turnCount}`);
  out(`Tools:   ${s.visibility?.toolCalls === 'not_visible' ? 'Not visible' : s.tool_count}`);
  // The family is part of the view, not a condition of it: a Deployment that cannot answer it still shows the session.
  const family = await reader.call('myco_sessions', { op: 'get', id: s.id, collection: 'family' });
  const familyFailure = !family.ok ? `${family.error.code}: ${family.error.message}` : answeredFailure(family.value);
  if (familyFailure === null && family.ok) for (const line of familyLines(family.value as SessionFamily)) out(line);
  else out(`Family:  not read (${familyFailure})`);
  if (s.summary) out(`\nSummary:\n${s.summary}`);
  return true;
}

interface ProjectActivity { id: string; name: string | null; session_count: number; last_activity_at: number | null; active: boolean }
const runWords: Record<RunStatus, string> = {
  pending: 'pending', running: 'running', queued: 'queued', completed: 'completed', failed: 'failed', skipped: 'skipped',
};
function runWord(text: string): string {
  const status = runStatus.decode(text);
  return typeof status === 'string' ? runWords[status] : status.text;
}

interface RunRow { task: string | null; status: string; started_at: number | null; queued_at: number | null; completed_at: number | null }

/** A byte count the Deployment measured, or why it could not. */
type ByteFact = { state: 'measured'; value: number; unit: 'bytes' } | { state: 'unavailable'; reason: string };
type StorageFact = ByteFact & { name: string; measuredAt: number | null };
/** How long the Deployment keeps processed raw transcript bytes. */
type RetentionFact = { state: 'forever'; configured: boolean } | { state: 'days'; days: number } | { state: 'unavailable'; reason: string };
interface DeploymentHealth {
  target: string | null;
  schema: { expected: number; found: number | null };
  /** Bytes this machine's credential has stored, as an administrator is answered: information, never a limit. */
  stored?: ByteFact;
  retention: { transcripts: RetentionFact };
  storage?: StorageFact[];
}

/** The Deployment's health over its member route, or why it is unavailable and whether that is a failure. */
async function readHealth(reader: DeploymentHandle): Promise<{ ok: true; health: DeploymentHealth } | { ok: false; reason: string; failed: boolean }> {
  const answer = await reader.post(STATUS_READ_PATH, {});
  if (!answer.ok) {
    return answer.error.code === ROUTE_MISSING
      ? { ok: false, reason: 'this Deployment does not report health yet; update it', failed: false }
      : { ok: false, reason: `${reader.serverUrl} did not answer (${answer.error.code}): ${answer.error.message}`, failed: true };
  }
  const health = answer.value as Partial<DeploymentHealth>;
  if (health.schema === undefined || health.retention === undefined) {
    return { ok: false, reason: `${reader.serverUrl} answered without its schema and retention; update it`, failed: true };
  }
  return { ok: true, health: health as DeploymentHealth };
}

const byteCount = (n: number): string => `${n.toLocaleString('en-US')} bytes`;
/** A fact as a line reads it; a state this CLI does not know is named rather than guessed at. */
const fact = (f: { state: string; value?: number; reason?: string }): string => {
  if (f.state === 'measured' && typeof f.value === 'number') return byteCount(f.value);
  if (f.state === 'unavailable') return `unavailable: ${f.reason ?? 'no reason given'}`;
  return `not understood by this CLI (state ${JSON.stringify(f.state)}); update it`;
};
/** How a storage measurement is labelled; a name with no label here is shown as sent. */
const MEASUREMENT_LABEL: Record<string, string> = { blob_bytes: 'Blobs', size: 'Database', reclaimable: 'Reclaimable', size_limit: 'Size limit', daily_quota: 'Daily quota' };
/** The column the health values start at: the longest known label, its colon and a space; a longer label keeps one space. */
const HEALTH_COLUMN = 13;
const healthLine = (label: string, value: string): string => `${`${label}:`.padEnd(HEALTH_COLUMN - 1)} ${value}`;
/** The transcript retention window as a line reads it; a state this CLI does not know is named rather than guessed at. */
const retentionWords = (r: { state: string; days?: number; configured?: boolean; reason?: string }): string => {
  if (r.state === 'forever') return `raw bytes kept forever (${r.configured === true ? 'retention set to 0' : 'no retention set'})`;
  if (r.state === 'days' && typeof r.days === 'number') return `raw bytes hot for ${r.days} day${r.days === 1 ? '' : 's'}; verified archives retained`;
  if (r.state === 'unavailable') return `unavailable: ${r.reason ?? 'no reason given'}`;
  return `not understood by this CLI (state ${JSON.stringify(r.state)}); update it`;
};

async function runStats(reader: DeploymentHandle, out: Out, err: Out): Promise<boolean> {
  const activity = await ask(reader, 'stats', err, 'myco_cortex', { op: 'projects_activity' }) as { projects: ProjectActivity[] } | null;
  if (activity === null) return false;
  const runs = await ask(reader, 'stats', err, 'myco_agent', { op: 'runs', limit: STATS_RUN_WINDOW }) as { data: { runs: RunRow[] } } | null;
  if (runs === null) return false;
  const read = await readHealth(reader);
  if (!read.ok && read.failed) err(`myco stats: health unavailable: ${read.reason}`);
  const project = activity.projects.find((p) => p.id === reader.projectId) ?? null;

  out('=== Myco Deployment ===');
  out(`Deployment: ${reader.serverUrl}`);
  if (read.ok) out(`Target:     ${read.health.target ?? 'unavailable: the Deployment names no target'}`);
  out(`Project:    ${reader.projectId}${project?.name ? ` (${project.name})` : ''}`);
  out(`Projects:   ${activity.projects.length} on this Deployment`);

  out('\n--- Health ---');
  if (!read.ok) {
    out(healthLine('Health', `unavailable: ${read.reason}`));
  } else {
    const { schema, stored, retention, storage } = read.health;
    out(healthLine('Schema', `expected ${schema.expected}, found ${schema.found ?? 'unavailable: the store answered no version'}`));
    if (stored !== undefined) out(healthLine('Stored', `${fact(stored)} by this machine`));
    out(healthLine('Transcripts', retentionWords(retention.transcripts)));
    for (const m of storage ?? []) {
      out(healthLine(MEASUREMENT_LABEL[m.name] ?? m.name, `${fact(m)}${typeof m.measuredAt === 'number' ? ` (measured ${iso(m.measuredAt)})` : ''}`));
    }
  }

  out('\n--- Data ---');
  out(`Sessions:      ${project?.session_count ?? 0}`);
  out(`Last activity: ${iso(project?.last_activity_at)}`);
  out(`Active:        ${project?.active ? 'yes' : 'no'} (activity in the last seven days)`);

  out(`\n--- Agent runs (latest ${STATS_RUN_WINDOW}) ---`);
  const rows = runs.data.runs;
  if (rows.length === 0) {
    out('No runs yet');
  } else {
    const last = rows[0];
    out(`Last run:   ${iso(last.started_at ?? last.queued_at)} ${last.task ?? 'unknown task'} (${runWord(last.status)})`);
    const byStatus = new Map<string, number>();
    for (const row of rows) byStatus.set(row.status, (byStatus.get(row.status) ?? 0) + 1);
    out(`By status:  ${[...byStatus].map(([status, n]) => `${runWord(status)} ${n}`).join(', ')}`);
  }
  return read.ok || !read.failed;
}

const USAGE: Record<MemberReadVerb, string> = {
  search: 'Usage: myco search <query>',
  vectors: 'Usage: myco vectors <query>',
  session: 'Usage: myco session [id|latest]',
  stats: 'Usage: myco stats',
};

/**
 * Answer one read verb from the Deployment over `source`. True when the verb
 * answered; false after a usage error, a credential that resolves nowhere, or
 * a Deployment that refused or failed the call — each written to stderr.
 */
export async function run(verb: MemberReadVerb, args: readonly string[], source: CredentialSource, deps: MemberVerbDeps = {}): Promise<boolean> {
  const out = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const operands = withoutCredentialFlag(args);
  const query = operands.join(' ').trim();
  if ((verb === 'search' || verb === 'vectors') && query.length === 0) { err(USAGE[verb]); return false; }
  if (verb === 'stats' && operands.length > 0) { err(USAGE.stats); return false; }
  if (verb === 'session' && operands.length > 1) { err(USAGE.session); return false; }

  const problem = source === 'registry' ? membershipProblem(deps) : null;
  if (problem !== null) { err(`myco ${verb}: ${problem}`); return false; }
  const reader = await openDeployment(source, deps);
  if (reader === null) {
    err(`myco ${verb}: no member credential resolves for this project (--credential ${source}); the reason is above`);
    return false;
  }
  switch (verb) {
    case 'search': return runSearch(reader, query, out, err);
    case 'vectors': return runVectors(reader, query, out, err);
    case 'session': return runSession(reader, operands[0], out, err);
    case 'stats': return runStats(reader, out, err);
  }
}
