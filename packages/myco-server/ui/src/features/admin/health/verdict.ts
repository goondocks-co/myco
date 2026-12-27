/**
 * "Is the server well?": five lines, and one verdict that follows from them. Each line weighs every fact that bears on
 * it, from the status read, from what needs you (including failures Myco keeps retrying) and from what Myco is doing
 * now, and takes the worst of them, so a line's answer, its words and the verdict always agree.
 *
 * A fact is one of: Yes; a known impairment (needs attention); a known outage (No); not known (unread, still
 * counting, nothing recent to go on, or read before a refresh that failed); or still being read. The verdict is No
 * when any line is No; Needs attention when no line is No and any line needs attention or is not known; Checking when
 * nothing is wrong so far and a read a line rests on has not answered yet; Yes only when every line is Yes. Optional
 * adoption, an access key nearing expiry, a member's name that failed to save and one offline runner while another can
 * work stay in "What needs you".
 */
import { QUEUE_REASON_WORDS } from '@goondocks/myco-shared/runner-fleet';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { CARD_TASK } from '@goondocks/myco-shared/turn-card';
import { runPath, STORAGE_ADDRESS } from '../../../routes/nav';
import { storageSentence, unknownWords } from '../settings/storage-words';
import { budgetHeld, budgetNeeded } from '@goondocks/myco-shared/budget-status';
import { budgetCountWords } from '../agents/WhenItWorks';
import type { StatusResponse } from '../../../lib/api';
import type { AgentsList } from '@goondocks/myco-shared/agents-list';
import type { JobArea } from '@goondocks/myco-shared/vocabulary';
import type { WorkNowAnswer } from '../../now/wire';
import type { AttentionAnswer, AttentionItem, AttentionKind } from '../../today/wire';
import { attentionWords, count, failingWhy, listed, MYCO_MEMBER_ID, setAsideMalformedWords, setAsideSessionPath } from '../../today/words';
import { cleanSessionText, UNTITLED_SESSION_LABEL } from '../../../lib/session-text';
import { SERVER_READS, serverItemWords, type ServerItem, type ServerReadName } from '../../today/server-items';
import { kindOf } from '../../work/words';
import { taskWords } from '@goondocks/myco-shared/task-words';
import { agedOutWords, backlogWords, capabilityWords, lastLearningWords, whenLabel } from './words';

/** How one line stands: Yes, a known impairment, a known outage, or not known (unread, counting, or no recent evidence). */
export type LineState = 'yes' | 'attention' | 'no' | 'unknown' | 'failed' | 'pending';

export type LineKey = 'sessions' | 'learning' | 'runners' | 'budget' | 'database';

export interface WellLine {
  key: LineKey;
  label: string;
  state: LineState;
  /** The line's answer in a word or two: Yes, or what is wrong. */
  answer: string;
  /** What the answer rests on. */
  detail: string;
  /** Rows shown beneath the line: what this server runs itself, only while one of them is not set up. */
  rows?: ReadonlyArray<{ label: string; ready: boolean }>;
  /** For Somewhere to run: how many runners can do Myco's work now, how many finish an update of their own, of how many. */
  runners?: { working: number; updating: number; total: number };
  /** For Learning from them: why nothing is being learned by itself now, where that is so. */
  resting?: 'held' | 'asked';
  /** Pages a fact on the line names, each a link beneath its words. */
  links?: ReadonlyArray<{ label: string; to: string }>;
}

export type Verdict = 'Yes' | 'Needs attention' | 'No' | 'Checking';

const LABELS: Readonly<Record<LineKey, string>> = {
  sessions: 'Sessions arriving',
  learning: 'Learning from them',
  runners: 'Somewhere to run',
  budget: 'Within budget',
  database: 'Database and storage',
};

/** Capture is recent while its newest receipt is this young; older, the line says it has been quiet. */
export const CAPTURE_RECENT_MS = 24 * 3_600_000;

/** The answer a line gives for an item that needs you; the verdict's sentence names the line alone for it. */
const NEEDS_A_LOOK = 'Needs a look';

/** One fact on a line: how it stands, its short answer, its words, and the pages it names. */
interface Fact { state: LineState; answer: string; words: string; links?: WellLine['links'] }

const RANK: Readonly<Record<LineState, number>> = { yes: 0, pending: 1, unknown: 2, failed: 2, attention: 3, no: 4 };
const fact = (state: LineState, answer: string, words: string): Fact => ({ state, answer, words });

/** A line from its facts: the worst of them gives its state and answer, and every fact's words are said. */
function lineOf(key: LineKey, facts: readonly Fact[], extra: Partial<WellLine> = {}): WellLine {
  const worst = facts.reduce((a, b) => (RANK[b.state] > RANK[a.state] ? b : a));
  const links = facts.flatMap((f) => f.links ?? []);
  return { key, label: LABELS[key], state: worst.state, answer: worst.answer, detail: facts.map((f) => f.words).filter(Boolean).join(' '), ...(links.length === 0 ? {} : { links }), ...extra };
}

/** A read as the lines weigh it: its answer, or undefined while it has none; whether its last read failed; whether it has yet to answer at all. */
export interface Read<T> { data: T | undefined; failed: boolean; pending: boolean }

/** What a read adds to a line besides its answer: still being read, unreadable, or an earlier answer its last refresh could not replace. */
function readFacts(read: Read<unknown>, what: string): Fact[] {
  if (read.data === undefined) {
    return [read.failed ? fact('unknown', 'Couldn’t check', `Couldn’t check ${what} just now.`) : fact('pending', 'Checking', `Still checking ${what}.`)];
  }
  return read.failed ? [fact('unknown', 'Couldn’t refresh', `Couldn’t refresh ${what} just now; this rests on what was read before.`)] : [];
}

/** The facts the lines read. */
export interface HealthFacts {
  now: number;
  projectName: (projectId: string) => string | null;
  status: Read<StatusResponse>;
  attention: Read<AttentionAnswer>;
  /** Store checks, automatic backups and the server's updates, an overdue backup already merged into a failed one. */
  server: readonly ServerItem[];
  /** The reads of those items that failed; an item read before them stays in `server`. */
  unchecked: readonly ServerReadName[];
  /** The reads of those items that have not answered yet. */
  checking: readonly ServerReadName[];
  work: Read<WorkNowAnswer>;
  agents: Read<AgentsList>;
}

/** The line each attention kind lowers; a kind not named here, or one this page does not know, stays in "What needs you" alone. */
const KIND_LINE: Readonly<Partial<Record<AttentionKind, LineKey>>> = {
  unreadable_secrets: 'sessions', transcripts_stopped: 'sessions', records_set_aside: 'sessions', harness_capture_silent: 'sessions', harness_needs_repair: 'sessions',
  stored_files_failing: 'sessions',
  outcome_failed: 'learning', runs_without_audit: 'learning', repository_preparation_failed: 'learning',
  no_worker: 'runners', runs_held_for_capability: 'runners', agent_work_stopped: 'runners', agent_took_over: 'runners',
  job_failing: 'database', run_body_stuck: 'database', search_index_behind: 'database', backup_overdue: 'database', storage_filling: 'database',
};

/** The line a failing job lowers, by what it affects. */
const JOB_LINE: Readonly<Record<JobArea, LineKey>> = {
  conversations: 'sessions', titles: 'learning', learning: 'learning', releases: 'learning', work: 'runners',
  search: 'database', figures: 'database', cleanup: 'database', deletion: 'database', access: 'database', backups: 'database', checks: 'database',
};
const lineOfItem = (item: AttentionItem): LineKey | undefined => item.kind === 'job_failing' ? JOB_LINE[item.affects] : KIND_LINE[item.kind];

/** What the attention read says about one line: each item on it, retrying or not, and its checks that could not be read. */
function attentionFacts(key: LineKey, { attention, server, now, projectName }: HealthFacts): Fact[] {
  if (attention.data === undefined) return readFacts(attention, 'what needs you');
  const backupFailed = server.some((item) => item.kind === 'backup_failed');
  const items = attention.data.items.filter((item) => lineOfItem(item) === key && !(backupFailed && item.kind === 'backup_overdue'));
  const unread = attention.data.unavailable.filter((kind) => KIND_LINE[kind] === key);
  return [
    ...failingTaskFacts(items.filter((item) => item.kind === 'outcome_failed'), projectName),
    ...items.filter((item) => item.kind !== 'outcome_failed').map((item: AttentionItem) => {
      const words = attentionWords(item, now, projectName);
      if (item.kind === 'unreadable_secrets') return fact('no', words.title, words.detail);
      if (item.kind === 'stored_files_failing') return fact('no', 'Can’t be stored', `${words.title}. ${words.detail}`);
      if (item.kind === 'no_worker') return fact('no', 'Nothing running work', `${words.title}.`);
      if (item.kind === 'storage_filling' && item.reachesAt === null) return fact('no', 'Full', `${words.title}. ${words.detail}`);
      if (item.kind === 'records_set_aside') return {
        ...fact('attention', NEEDS_A_LOOK, `${words.title}. ${setAsideMalformedWords(item.invalidJsonRecords)}`.trimEnd()),
        links: setAsideLinks(item),
      };
      return fact('attention', NEEDS_A_LOOK, `${words.title}.`);
    }),
    ...(unread.length === 0 ? [] : [fact('unknown', 'Couldn’t check', 'Not every check on it could be read.')]),
    ...readFacts(attention, 'what needs you'),
  ];
}

/** How many projects a failing task's line names before it counts the rest. */
const PROJECTS_NAMED = 3;

/** One fact for each task that fails: how often, in which projects, why its latest run failed, and that run. */
function failingTaskFacts(items: ReadonlyArray<Extract<AttentionItem, { kind: 'outcome_failed' }>>, projectName: HealthFacts['projectName']): Fact[] {
  return [...new Set(items.map((item) => item.task))].map((task) => {
    const failing = items.filter((item) => item.task === task);
    const latest = failing.reduce((a, b) => (b.latestAt > a.latestAt ? b : a));
    const failures = failing.reduce((sum, item) => sum + item.failures, 0);
    const named = [...new Set(failing.map((item) => projectName(item.projectId) ?? 'a project you can’t see'))];
    const where = named.length <= PROJECTS_NAMED ? named : [...named.slice(0, PROJECTS_NAMED - 1), `${named.length - PROJECTS_NAMED + 1} other projects`];
    const { doing, run } = taskWords(task);
    const words = `${count(failures, ...run)} failed in ${listed(where)}, and none has worked there since. The latest: ${failingWhy(latest)}`;
    return { ...fact('attention', NEEDS_A_LOOK, words), links: [{ label: `Latest failed run of ${doing}`, to: runPath(latest.projectId, latest.runId) }] };
  });
}

/** The sessions a set-aside item names, newest first, each by its title and opened at its transcript's facts. */
function setAsideLinks(item: Extract<AttentionItem, { kind: 'records_set_aside' }>): WellLine['links'] {
  return item.newest.map((session) => ({ label: cleanSessionText(session.title, null) ?? UNTITLED_SESSION_LABEL, to: setAsideSessionPath(session) }));
}

/** The reads of store checks and automatic backups bear on the database line. */
const UNCHECKED_ON_DATABASE: readonly ServerReadName[] = [SERVER_READS.storeChecks, SERVER_READS.backups];

/**
 * What the store checks and automatic backups say about the database, and which of their reads failed. A server update
 * stays in What needs you.
 */
function serverFacts({ server, unchecked, checking }: HealthFacts): Fact[] {
  const found = server.filter((item) => item.kind !== 'server_update').map((item) => fact('attention', NEEDS_A_LOOK, `${serverItemWords(item).title}.`));
  const unread = unchecked.filter((name) => UNCHECKED_ON_DATABASE.includes(name));
  const reading = checking.filter((name) => UNCHECKED_ON_DATABASE.includes(name) && !unread.includes(name));
  return [
    ...found,
    ...(unread.length === 0 ? [] : [fact('unknown', 'Couldn’t check', `Couldn’t check ${unread.join(' or ')} just now.`)]),
    ...(reading.length === 0 ? [] : [fact('pending', 'Checking', `Still checking ${reading.join(' and ')}.`)]),
  ];
}

/** A failed refresh keeps what was read, and says so. */
const staleFacts = ({ status }: HealthFacts): Fact[] => (status.failed && status.data !== undefined
  ? [fact('unknown', 'Couldn’t refresh', 'Couldn’t refresh this just now; it shows what was read before.')] : []);

const missing = (status: StatusResponse, ...reads: string[]): boolean => reads.some((read) => status.unavailable?.includes(read) === true);

/** The newest capture a person's agent sent, said as a receipt: when, from whom and for which project. Myco's own runs are not counted. */
function sessionsFact(status: StatusResponse, { now, projectName }: HealthFacts): Fact {
  if (missing(status, 'capture')) return fact('failed', 'Couldn’t read', 'Couldn’t read what was last received just now.');
  const newest = (status.capture ?? []).filter((row) => row.member?.id !== MYCO_MEMBER_ID)
    .reduce<NonNullable<StatusResponse['capture']>[number] | null>((best, row) => (best === null || row.lastEventAt > best.lastEventAt ? row : best), null);
  if (newest === null) return fact('unknown', 'Nothing lately', 'Nothing has been received from anyone’s agents lately.');
  const from = newest.machineName ?? newest.member?.label ?? 'a machine whose owner isn’t known';
  const project = projectName(newest.projectId) ?? 'a project you can’t see';
  const receipt = `Last capture received ${agoWords(newest.lastEventAt, now)}, from ${from} for ${project}.`;
  return now - newest.lastEventAt <= CAPTURE_RECENT_MS ? fact('yes', 'Yes', receipt) : fact('unknown', 'Quiet', `Quiet since then. ${receipt}`);
}

/** The keys Myco's work gives due work no machine has taken, queued or not: `<kind>:<project>:<task>`. */
const UNTAKEN_KEYS = ['unclaimed:', 'pulled:'];

/** How long work waits for a machine before Myco's work names it as untaken. */
const UNTAKEN_MS = 30 * 60_000;
/** Whether work may be untaken in a Project `useWorkNow` did not read: the server's own counts have learning ready in some Project, or a queued run that old. */
function mayBeUntakenElsewhere({ learning, workers }: StatusResponse, now: number): boolean {
  const queue = workers?.queue;
  const queuedLong = queue === undefined || queue.count === null || (queue.oldestAt !== null && now - queue.oldestAt >= UNTAKEN_MS);
  return learning?.readyProjects !== 0 || queuedLong;
}

/** Whether a run now is processing sessions: learning, turn summaries or titles. */
const processesSessions = (task: string): boolean => {
  const kind = kindOf(task);
  return kind === 'learn' || kind === 'title' || task === CARD_TASK;
};

/**
 * When learning last completed and what waits for it, in the server's words, and whether a backlog is moving: work
 * running now, or due work no machine has taken. Waiting for its schedule is ordinary. Nothing waiting is Yes; counts
 * still being built, and work that could not all be read, are not known.
 */
function learningFact(status: StatusResponse, facts: HealthFacts): Fact {
  const now = learningNowFact(status, facts);
  const record = status.learning == null ? null : agedOutWords(status.learning.agedOutSessions, status.learning.state !== 'ready');
  return record === null ? now : { ...now, words: `${now.words} ${record}` };
}

/** What learning has done and has waiting now; sessions closed unlearned are history, said after it by `learningFact`. */
function learningNowFact(status: StatusResponse, { now, work }: HealthFacts): Fact {
  const learning = status.learning;
  if (missing(status, 'learning') || learning == null) return fact('failed', 'Couldn’t read', 'Couldn’t read how learning stands just now.');
  if (missing(status, 'transcriptBacklog')) return fact('failed', 'Couldn’t read', 'Couldn’t read the transcripts waiting to be read just now.');
  const said = [lastLearningWords(learning.lastCompleted, now), learning.line, backlogWords(status.transcriptBacklog)].filter((part) => part !== null).join(' ');
  if (learning.state !== 'ready' || learning.dueSessions === undefined) return fact('unknown', 'Still counting', said);
  const backlog = learning.dueSessions > 0 || (learning.turnsAwaitingCards ?? 0) > 0;
  if (!backlog) return fact('yes', 'Yes', said);
  if (work.data === undefined) return work.failed
    ? fact('unknown', 'Unknown', `${said} Whether learning is moving couldn’t be read.`)
    : fact('pending', 'Checking', `${said} Still checking whether learning is moving.`);
  if (work.data.unavailable.length > 0) return fact('unknown', 'Unknown', `${said} Not all of what Myco is doing could be read, so whether learning is moving is not known.`);
  const stuck = work.data.needsYou.filter((need) => UNTAKEN_KEYS.some((kind) => need.key.startsWith(kind)) && processesSessions(need.key.slice(need.key.lastIndexOf(':') + 1)));
  if (stuck.length > 0) return fact('attention', 'Stuck', `${said} ${stuck.map((need) => `${need.what}.`).join(' ')}`);
  const { read, total, hasMore } = work.data.projects;
  if (hasMore && mayBeUntakenElsewhere(status, now)) return fact('unknown', 'Unknown', `${said} Only ${read} of ${total} projects could be checked, so whether learning is stuck in another is not known.`);
  const running = work.data.running.filter((run) => processesSessions(run.task));
  if (running.length > 0) return fact('yes', 'Catching up', `${said} Running now: ${[...new Set(running.map((run) => taskWords(run.task).doing))].join(', ')}.`);
  if (learning.held === true) return fact('yes', 'Waiting', said);
  const next = work.data.waiting.find((item) => item.key === 'learning')?.nextAt ?? null;
  return fact('yes', 'Catching up', `${said} ${next === null ? 'It starts on its schedule.' : next <= now ? 'The next session is due now.' : `The next session is due ${whenLabel(next, now)}.`}`);
}

const ONLINE: ReadonlySet<string> = new Set(['Online', 'Busy']);

/** The runners that can do Myco's work now (online, with an agent they can use), and runs held for a reason a person can change. */
function runnersFacts(status: StatusResponse, { now, agents }: HealthFacts): { facts: Fact[]; counts?: WellLine['runners'] } {
  if (missing(status, 'workers') || status.workers?.available !== true || status.workers.fleet == null) return { facts: [fact('failed', 'Couldn’t read', 'Couldn’t read the runners just now.')] };
  const runners = status.workers.fleet.flatMap((row) => (row.runnerDetails === undefined || row.runnerDetails.state === 'removed' ? [] : [row.runnerDetails]));
  if (runners.length === 0) return { facts: [fact('yes', 'None set up', 'No machine is set to run Myco’s work. Add a runner under Settings › Agents to have Myco learn from sessions.')] };
  const learns = new Set((agents.data?.runners ?? []).filter((runner) => runner.standings.some((standing) => standing.takes.includes('extract-curate'))).map((runner) => runner.id));
  const canWork = (runner: (typeof runners)[number]) => ONLINE.has(runner.display) && (agents.data === undefined || learns.has(runner.id));
  const working = runners.filter(canWork);
  // A runner checks each update of its own for a few minutes before it works again: a pause that ends by itself, unless it is known to have no agent for learning.
  const cannot = new Set((agents.data?.runners ?? []).filter((runner) => !learns.has(runner.id) && runner.standings.every((standing) => standing.state !== 'unknown')).map((runner) => runner.id));
  const updating = runners.filter((runner) => runner.display === 'Not ready' && runner.readiness.code === 'updating' && !cannot.has(runner.id));
  const each = runners.map((runner) => (canWork(runner) ? `${runner.name} can work${runner.display === 'Busy' ? ' and is working' : ''}`
    : updating.includes(runner) ? `${runner.name} is finishing an update, which takes about five minutes`
      : ONLINE.has(runner.display) ? `${runner.name} is online but has no agent it can use for learning`
      : `${runner.name} is ${runner.display.toLowerCase()}${runner.lastSeenAt === null ? '' : `, last seen ${agoWords(runner.lastSeenAt, now)}`}`)).join('. ');
  const answer = `${working.length} of ${runners.length} can work`;
  const facts: Fact[] = [working.length === 0 && updating.length > 0 ? fact('yes', 'Updating', `${each}.`) : working.length === 0 ? fact('no', answer, `${each}. Nothing can run Myco’s work until one can.`) : fact('yes', answer, `${each}.`)];
  facts.push(...readFacts(agents, 'which agent each runner can use for learning'));
  const queue = status.workers.queue;
  if (queue === undefined || queue.state === 'building' || queue.count === null) facts.push(fact('unknown', 'Unknown', 'Whether runs are waiting couldn’t be read.'));
  else {
    const blocked = queue.reasons.filter(({ reason, count }) => reason !== 'ready' && reason !== 'capacity' && reason !== 'updating' && (count ?? 1) > 0);
    if (blocked.length > 0) facts.push(fact('attention', 'Runs held', blocked.map(({ reason }) => QUEUE_REASON_WORDS[reason]).join(' ')));
  }
  return { facts, counts: { working: working.length, updating: updating.length, total: runners.length } };
}

/** What counts against the daily budget now, in the words Settings › Agents uses; reached or holding a task, Myco waits for room. */
function budgetFacts(status: StatusResponse): Fact[] {
  if (missing(status, 'budget')) return [fact('failed', 'Couldn’t read', 'Couldn’t read what counts against the budget just now.')];
  const budget = status.budget;
  const words = `${budgetCountWords({ isPending: false, isError: false }, budget)}.`;
  if (budget === undefined) return [fact('unknown', 'Unknown', words)];
  if (!budget.active) return [fact('yes', 'Not applied', words)];
  if (budget.state === 'building' || budget.automaticUsd === null) return [fact('unknown', 'Measuring', words)];
  const spent = budget.automaticUsd + (budget.manualUsd ?? 0);
  const limit = `The budget is $${budget.dailyUsd.toFixed(2)} for any 24 hours`;
  const held = budgetHeld(budget);
  // Room coming back starts nothing that needs more than the whole budget.
  const waits = held.some((work) => work.reason === 'budget_too_small') ? '' : '; Myco waits until it has room again';
  const facts = [spent >= budget.dailyUsd ? fact('attention', 'Reached', `${words} ${limit}${waits}.`) : fact('yes', 'Yes', `${words} ${limit}.`)];
  for (const head of held) {
    facts.push(fact('attention', 'Holding work', head.reason === 'budget_too_small'
      ? `Held: ${taskWords(head.task).doing} needs a budget of at least ${budgetNeeded(head.requiredUsd!)} to start.`
      : `Held: ${taskWords(head.task).doing} waits for room in the budget.`));
  }
  return facts;
}

/** Whether the database answers at the expected version, and what storage this server reports set up; stored files are not read back. */
function databaseFacts(status: StatusResponse, { attention }: HealthFacts): { facts: Fact[]; rows?: WellLine['rows'] } {
  if (status.database?.readable === false) return { facts: [fact('no', 'Not answering', 'The database did not answer the read check.')] };
  if (missing(status, 'schema')) return { facts: [fact('failed', 'Couldn’t read', 'Couldn’t read the database version just now.')] };
  const schema = status.schema;
  if (!schema.matches) {
    return { facts: [fact('no', 'Wrong version', schema.found === null ? 'The database version could not be read.'
      : `The database holds version ${schema.found}; this server expects ${schema.expected}. Some pages may fail until they match.`)] };
  }
  const facts = [status.database === undefined
    ? fact('unknown', 'Unknown', `At the version this server expects (${schema.expected}); whether it answers reads is unknown.`)
    : fact('yes', 'Yes', `Answering, at the version this server expects (${schema.expected}).`)];
  const notSetUp = status.capabilities.filter((capability) => !capability.present);
  let rows: WellLine['rows'];
  if (status.capabilities.length === 0) facts.push(fact('unknown', 'Storage unknown', 'This server reports no storage set-up.'));
  else if (notSetUp.length > 0) {
    facts.push(fact('attention', 'Not all set up', 'Not everything this server runs itself is set up:'));
    rows = status.capabilities.map((capability) => ({ label: capabilityWords(capability), ready: capability.present }));
  } else if (attention.data?.items.some((item) => item.kind === 'stored_files_failing')) facts.push(fact('attention', NEEDS_A_LOOK, 'It can’t write its stored files; Sessions arriving says more.'));
  else facts.push(fact('yes', 'Yes', 'Its storage is set up; stored files are not read back here.'));
  if (status.target === 'cloudflare') facts.push(fact('yes', 'Yes', 'Cloudflare can put the database back to a recent point; Backups says how.'));
  return { facts, ...(rows === undefined ? {} : { rows }) };
}

/**
 * How full the database is, from the read its item in "What needs you" comes from. A size or limit nobody knows is not
 * known here either, with its reason; a read that failed is already among the checks that could not be read.
 */
function storageFacts({ attention }: HealthFacts): Fact[] {
  const storage = attention.data?.storage ?? null;
  if (storage === null) return [];
  const { size, limit } = storage;
  if (size.state === 'known' && limit.state === 'known') return [fact('yes', 'Yes', storageSentence(storage))];
  // A plan nobody chose, on a database whose size leaves it open, is a note on a line that is otherwise well.
  const planOpen = size.state === 'known' && limit.state === 'unknown' && limit.reason === 'plan_not_stated';
  const reasons = [size, limit].flatMap((figure) => figure.state === 'unknown' ? [figure.reason] : []);
  return [{
    ...fact(planOpen ? 'yes' : 'unknown', planOpen ? 'Yes' : size.state === 'unknown' ? 'Size unknown' : 'Limit unknown', [storageSentence(storage), ...reasons.map(unknownWords)].join(' ')),
    ...(reasons.includes('plan_not_stated') ? { links: [{ label: 'Choose the plan', to: STORAGE_ADDRESS }] } : {}),
  }];
}

/** Why learning does nothing by itself now: it waits to be asked, or something holds what waits. */
function restingOf({ learning }: StatusResponse, work: HealthFacts['work']): Pick<WellLine, 'resting'> {
  if (learning?.automatic === false) return { resting: 'asked' };
  return learning?.held === true && !work.data?.running.some((run) => processesSessions(run.task)) ? { resting: 'held' } : {};
}

/** The five lines, in the order the page says them. */
export function wellLines(facts: HealthFacts): WellLine[] {
  const status = facts.status.data;
  if (status === undefined) return unreadLines();
  const stale = staleFacts(facts);
  const runners = runnersFacts(status, facts);
  const database = databaseFacts(status, facts);
  return [
    lineOf('sessions', [sessionsFact(status, facts), ...attentionFacts('sessions', facts), ...stale]),
    lineOf('learning', [learningFact(status, facts), ...(facts.work.data !== undefined && facts.work.failed ? readFacts(facts.work, 'what Myco is doing') : []), ...attentionFacts('learning', facts), ...stale], restingOf(status, facts.work)),
    lineOf('runners', [...runners.facts, ...attentionFacts('runners', facts), ...stale], runners.counts === undefined ? {} : { runners: runners.counts }),
    lineOf('budget', [...budgetFacts(status), ...stale]),
    lineOf('database', [...database.facts, ...storageFacts(facts), ...attentionFacts('database', facts), ...serverFacts(facts), ...stale], database.rows === undefined ? {} : { rows: database.rows }),
  ];
}

/** Every line, when the status read has no answer: each says it could not be read. */
export function unreadLines(): WellLine[] {
  return (Object.keys(LABELS) as LineKey[]).map((key) => lineOf(key, [fact('failed', 'Couldn’t read', 'Couldn’t read this server’s status just now.')]));
}

/** The verdict the lines give, by the rule this module states, with one sentence saying why. */
export function verdictOf(lines: readonly WellLine[]): { verdict: Verdict; sentence: string } {
  const no = lines.filter((entry) => entry.state === 'no');
  const pending = lines.filter((entry) => entry.state === 'pending');
  const unsure = lines.filter((entry) => entry.state !== 'yes' && entry.state !== 'no' && entry.state !== 'pending');
  if (no.length === 0 && unsure.length === 0 && pending.length > 0) {
    return { verdict: 'Checking', sentence: `Nothing wrong so far. Still checking: ${pending.map((entry) => entry.label.toLowerCase()).join(', ')}.` };
  }
  if (no.length === 0 && unsure.length === 0) {
    const runners = lines.find((entry) => entry.key === 'runners')?.runners;
    if (runners === undefined) return { verdict: 'Yes', sentence: 'Sessions are arriving. Myco isn’t learning from them, because no machine is set to run its work.' };
    const working = runners.working === 0 && runners.updating > 0 ? `${runners.updating === 1 ? 'a runner is' : `${runners.updating} runners are`} finishing an update`
      : `${runners.working} of ${runners.total} ${runners.total === 1 ? 'runner' : 'runners'} can work`;
    const resting = lines.find((entry) => entry.key === 'learning')?.resting;
    if (resting === undefined) return { verdict: 'Yes', sentence: runners.working === 0 && runners.updating > 0 ? `Sessions are arriving, and ${working}. Learning from them goes on after it.`
      : `Sessions are arriving, Myco is learning from them, and ${working}.` };
    return { verdict: 'Yes', sentence: `Sessions are arriving, and ${working}. ${resting === 'asked'
      ? 'Myco learns from them only when someone asks, because it isn’t set to learn by itself.' : 'Learning from them is waiting; its line below says for what.'}` };
  }
  const named = (entries: readonly WellLine[]) => entries.map((entry) => (entry.answer === NEEDS_A_LOOK ? entry.label.toLowerCase() : `${entry.label.toLowerCase()} (${entry.answer.toLowerCase()})`)).join(', ');
  const sentence = [no.length > 0 ? `Not working: ${named(no)}.` : null, unsure.length > 0 ? `Needs a look: ${named(unsure)}.` : null].filter(Boolean).join(' ');
  return { verdict: no.length > 0 ? 'No' : 'Needs attention', sentence };
}
