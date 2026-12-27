import { runProgress, runStatus } from '@goondocks/myco-shared/vocabulary';
/**
 * The Sessions pages' words: the filters' options, the table's cells, and what
 * came of a session, in the reader's vocabulary. A run reads as what it did
 * with the session, a member by their name, and no id is ever shown.
 */
import type { FilterDefinition, SelectOption } from '../../design';
import { memberLabel } from '../../lib/member-name';
import { agentName, count, memberName, MYCO_MEMBER_ID, sinceWords } from '../today/words';
import type { SessionRun } from './wire';
import { clockWords, dayWords } from '@goondocks/myco-shared/time-words';

export { agentName, count, memberName, sinceWords, sporeLine, sporeTypeWord, whenWithTime } from '../today/words';

/** Whose session a list row is: the reader, the member by name, or a teammate nobody has named. */
export function whoseSession(session: { memberId: string | null; memberLabel: string | null }, viewerId: string | null): string {
  return session.memberId !== null && session.memberId === viewerId ? 'You' : memberName(session) ?? 'A teammate';
}

/** Who typed a session's prompts, as its page names them: the reader, the member by name, or a member whose name is not known. */
export function promptAuthor(session: { memberId: string | null; memberLabel: string | null }, viewerId: string | null): string {
  return session.memberId !== null && session.memberId === viewerId ? 'you' : memberName(session) ?? 'a member';
}

export const INCOMPLETE_REPLY_NOTICE = 'The latest reply appears here once it is complete.';

/** The filter keys the table holds in the URL, in the order the bar shows them. */
export const SESSION_FILTER_KEYS = ['agent', 'member', 'state', 'window'] as const;

/** Open means live: heard from within the server's idle close with no end recorded. A session gone quiet without an end reads as ended. */
export const STATE_FILTER: FilterDefinition = {
  key: 'state',
  label: 'State',
  options: [
    { value: 'all', label: 'Open or ended', short: 'State' },
    { value: 'open', label: 'Open' },
    { value: 'ended', label: 'Ended' },
  ],
};

/** Which sessions were active in a period: running at some point in it, whenever they started. */
export const WINDOW_FILTER: FilterDefinition = {
  key: 'window',
  label: 'Active',
  options: [
    { value: 'all', label: 'Active any time', short: 'Active: any time' },
    { value: 'today', label: 'Active today' },
    { value: 'week', label: 'Active in the past 7 days', short: 'Past 7 days' },
    { value: 'month', label: 'Active in the past 30 days', short: 'Past 30 days' },
  ],
};

/**
 * The period a window names, from its first day's start to the start of
 * tomorrow, on day boundaries so it holds still while the day lasts; null for
 * any time.
 */
export function windowBounds(window: string, now: number): { since: number; until: number } | null {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const today = start.getTime();
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const until = tomorrow.getTime();
  const back = (days: number) => { const d = new Date(today); d.setDate(d.getDate() - days); return d.getTime(); };
  if (window === 'today') return { since: today, until };
  if (window === 'week') return { since: back(6), until };
  if (window === 'month') return { since: back(29), until };
  return null;
}

/**
 * When a row's session started, as the Started cell reads: the time of day, or
 * "since yesterday 21:40" when it started before the period its group or the
 * filter covers.
 */
export function startedWords(startedAt: number, periodStart: number, now: number): string {
  return startedAt < periodStart ? sinceWords(startedAt, now) : clockWords(startedAt);
}

/** The agents Myco captures from, in the order the filter offers them. */
const KNOWN_AGENTS = ['claude-code', 'codex', 'cursor', 'grok-build', 'opencode', 'pi', 'antigravity', 'copilot', 'windsurf'] as const;

/**
 * The agent filter: every agent Myco captures from, plus any the listed rows or
 * the URL name that the list does not know, so a picked agent never vanishes.
 */
export function agentFilter(seen: readonly (string | null)[], picked: string): FilterDefinition {
  const ids = new Set<string>(KNOWN_AGENTS);
  for (const agent of [...seen, picked]) if (agent !== null && agent !== '' && agent !== 'all') ids.add(agent);
  const options: SelectOption[] = [...ids].map((id) => ({ value: id, label: agentName(id) }));
  return { key: 'agent', label: 'Agent', options: [{ value: 'all', label: 'Any agent', short: 'Agent' }, ...options] };
}

/** A member as the filter offers them. An administrator also reads when they joined and when they left. */
export interface MemberChoice {
  id: string;
  label: string | null;
  createdAt?: number;
  revokedAt?: number | null;
}

/**
 * The member filter, one choice for each person. Only a member whose label
 * names them is offered: one whose label is only their id would have to show
 * the id. People of the same name are told apart by their standing on the
 * server, and numbered where that is the same. Myco's own account reads "Myco".
 */
export function memberFilter(members: readonly MemberChoice[], picked: string): FilterDefinition {
  const named = members.flatMap((member) => {
    const name = member.id === MYCO_MEMBER_ID ? 'Myco' : memberLabel(member);
    return name === null ? [] : [{ member, name }];
  });
  const which = ({ revokedAt, createdAt }: MemberChoice) => revokedAt != null ? 'removed' : createdAt === undefined ? '' : `joined ${dayWords(createdAt)}`;
  const options: SelectOption[] = named.map(({ member, name }) => {
    const alike = named.filter((other) => other.name === name).map((other) => other.member);
    if (alike.length === 1) return { value: member.id, label: name };
    const same = alike.filter((other) => which(other) === which(member));
    const told = [which(member), same.length === 1 ? '' : String(same.indexOf(member) + 1)].filter((part) => part !== '');
    return { value: member.id, label: `${name} (${told.join(', ')})` };
  });
  options.sort((a, b) => a.label.localeCompare(b.label));
  if (picked !== 'all' && !options.some((option) => option.value === picked)) options.push({ value: picked, label: picked });
  return { key: 'member', label: 'Member', options: [{ value: 'all', label: 'Any member', short: 'Member' }, ...options] };
}

/** How long a session ran, in words: "12 min", "3 h 5 min", "2 days". */
export function spanWords(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  return `${Math.round(hours / 24)} days`;
}

/** What a task of Myco's does, by the task's name. */
type TaskKind = 'learn' | 'title' | 'map' | 'seed' | 'other';

const TASK_KINDS: Readonly<Record<string, TaskKind>> = {
  'extract-curate': 'learn',
  'title-summary': 'title',
  'canopy-map': 'map',
  'vault-seed': 'seed',
};

function kindOf(task: string | null): TaskKind {
  return task === null ? 'other' : TASK_KINDS[task] ?? 'other';
}

/** How a run that did not finish its work ended, or how far it is; null for one that finished. */
export function runStanding(run: Pick<SessionRun, 'status' | 'result'>): { words: string; tone: 'bad' | 'warn' | 'neutral' } | null {
  const progress = runProgress(run.status);
  if (progress !== null) return { words: progress, tone: 'warn' };
  switch (run.result) {
    case 'failed':
    case 'failed_with_output': return { words: 'Failed', tone: 'bad' };
    case 'interrupted': return { words: 'Interrupted', tone: 'warn' };
    case 'cancelled': return { words: 'Cancelled', tone: 'neutral' };
    case 'produced':
    case 'unchanged': return null;
    case null: return { words: 'Held off', tone: 'neutral' };
  }
}

/** What a run did with this session, in one line: the outcome it came to, or what it was for when it came to none. */
export function runHeadline(run: SessionRun): string {
  if (!runStatus.has(run.status)) return run.status;
  if (run.status === runStatus.key.pending) return 'Myco is starting work on it';
  const kind = kindOf(run.task);
  const failed = run.result === 'failed' || run.result === 'failed_with_output';
  const finished = run.result === 'produced' || run.result === 'unchanged';
  if (run.spores > 0) return `Myco learned ${count(run.spores, 'spore')} from it`;
  if (kind === 'title') {
    if (run.titled) return 'Myco titled it';
    if (failed) return 'Myco couldn’t title it';
    return 'Myco was asked to title it';
  }
  if (kind === 'learn' || kind === 'seed') return failed ? 'Myco couldn’t learn from it' : finished ? 'Myco learned nothing new from it' : 'Myco was asked to learn from it';
  if (kind === 'map') return 'Myco read it while updating the code map';
  return failed ? 'A task of Myco’s failed on it' : finished ? 'A task of Myco’s worked on it' : 'Myco was asked to work on it';
}

/**
 * Whether the Deployment knows the run read the session. A run listed with no
 * read time is known only by its dispatch or by what it wrote from the session:
 * there is no record of its reading, which is not the same as its reading nothing.
 */
export function readWords(run: Pick<SessionRun, 'readAt'>, when: (at: number) => string): string {
  return run.readAt === null ? 'No record of what it read' : `Read it ${when(run.readAt)}`;
}

/** What the records a transcript's reads set aside each say, by the reason the server names, one record and several. */
const SET_ASIDE_WORDS: Readonly<Record<string, readonly [one: string, many: string]>> = {
  other_session: ['names another session', 'name another session'],
  no_record_id: ['carries no id Myco names records by', 'carry no id Myco names records by'],
  unnamed_tool: ['names no tool', 'name no tool'],
  outside_turn: ['falls outside any turn Myco read', 'fall outside any turn Myco read'],
  invalid_json: ['is malformed', 'are malformed'],
};

/**
 * One sentence saying how many conversation records of a transcript were read and not shown in full, and why: "214 records
 * in this session’s transcript were read and not shown in full (they name another session)". Null when none were.
 */
export function setAsideSentence(counts: Readonly<Record<string, number>> | undefined, subagent?: boolean): string | null {
  const held = Object.entries(counts ?? {}).filter(([reason, n]) => n > 0 && SET_ASIDE_WORDS[reason] !== undefined);
  if (held.length === 0) return null;
  const total = held.reduce((sum, [, n]) => sum + n, 0);
  const says = (reason: string, n: number) => SET_ASIDE_WORDS[reason]![n === 1 ? 0 : 1];
  const why = held.length === 1 ? `${total === 1 ? 'it' : 'they'} ${says(held[0]![0], total)}`
    : held.map(([reason, n]) => `${n.toLocaleString()} ${says(reason, n)}`).join('; ');
  const source = subagent === undefined ? 'this session’s transcripts' : subagent ? 'this sub-agent’s transcript' : 'this session’s transcript';
  return `${count(total, 'record')} from ${source} ${total === 1 ? 'was' : 'were'} read and not shown in full (${why}).`;
}
