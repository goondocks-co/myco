import { count } from '@goondocks/myco-shared/count-words';
import { DECISION_PROVIDER_WORDS, decisionHoldWords } from '@goondocks/myco-shared/decision-words';
import { ranSinceHookRepair } from '@goondocks/myco-shared/hook-trust';
import { interruptionWords } from '@goondocks/myco-shared/run-control';
/**
 * Today's words: every sentence the page shows, built from the numbers the
 * server answers. Nothing here names a mechanism or shows an id; a run reads
 * as what it produced, a machine by its name, and the account Myco's own work
 * signs in as reads "Myco".
 */
import { runErrorWords } from '../work/words';
import { kindWords, runNoun, times } from '../work/words';
import { jobArea, type JobArea } from '@goondocks/myco-shared/vocabulary';
import { taskDoing, taskVerb, taskWords } from '@goondocks/myco-shared/task-words';
import { harnessToolsElsewhere } from '@goondocks/myco-shared/setup-guidance';
import { HELD_CAPTURE_TTL_DAYS } from '@goondocks/myco-shared/member-protocol';
import { REPOSITORY_CHECKOUT_CAPABILITY, REPOSITORY_DIGESTS_CAPABILITY } from '@goondocks/myco-shared/repository';
import { harnessLabel } from '../../lib/harness';
import { memberLabel } from '../../lib/member-name';
import { formatStorageBytes, untilUnits } from '../../lib/format';
import { AGENTS_ADDRESS, BACKUP_SCHEDULE_ADDRESS, BACKUPS_ADDRESS, DECISION_MODELS_ADDRESS, PLACEMENT_PATH, PROJECT_SETTINGS_ANCHORS, PROJECT_SETTINGS_SUFFIX, projectPath, projectRepositoryPath, RUNNERS_PATH, runPath, STORAGE_ADDRESS, STORED_KEYS_ADDRESS, UPKEEP_ADDRESS } from '../../routes/nav';
import { hasRunOutput } from './timeline';
import { quickJobsHoldWords } from '../../lib/quick-jobs-hold';
import type { MachineHarnessHealth, AttentionItem, AttentionKind, CaptureRow, HeldState, OutcomeKind, TodaySession, TodaySpore, UncapturedReason, UncapturedRootItem, WorkRun } from './wire';
import { agoWords, clockWords, dayWords } from '@goondocks/myco-shared/time-words';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The member every run Myco dispatches signs in as. It is Myco, never a person. */
export const MYCO_MEMBER_ID: typeof import('../../../../src/constants').HARNESS_MEMBER_ID = 'mem_harness';

export { count };

/** A list in prose: "A", "A and B", "A, B and C". */
export function listed(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** A day as its heading reads: "Tuesday, September 29", with the year when it is not this one. */
export function dayHeading(at: number, now: number): string {
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Date(at).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** An instant as "at 09:39" today, "yesterday at 23:05", else "on Sep 24". */
export function when(at: number, now: number): string {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  if (at >= startOfToday.getTime()) return `at ${clockWords(at)}`;
  if (at >= startOfToday.getTime() - DAY) return `yesterday at ${clockWords(at)}`;
  return `on ${new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

/**
 * When something that started before the period on screen began, as "since"
 * words: "since 09:12" today, "since yesterday 21:40", else "since Sep 24, 21:40".
 */
export function sinceWords(at: number, now: number): string {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  if (at >= startOfToday.getTime()) return `since ${clockWords(at)}`;
  if (at >= startOfToday.getTime() - DAY) return `since yesterday ${clockWords(at)}`;
  return `since ${new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${clockWords(at)}`;
}


/** An instant with its day when that is not today: "at 09:39", "yesterday at 23:05", "on Sep 24 at 21:40". */
export function whenWithTime(at: number, now: number): string {
  const said = when(at, now);
  return said.startsWith('on ') ? `${said} at ${clockWords(at)}` : said;
}

/** An agent as a person reads it, by the one name each harness has everywhere; a session that names none says so. */
export function agentName(agent: string | null): string {
  if (agent === null || agent === '') return harnessLabel('unrecorded');
  return harnessLabel(agent);
}

/** Who ran a session: Myco for its own runs, else the member's name, else nobody named; never a member's id. */
export function memberName(session: Pick<TodaySession, 'memberId' | 'memberLabel'>): string | null {
  if (session.memberId === MYCO_MEMBER_ID) return 'Myco';
  if (session.memberId === null) return null;
  return memberLabel({ id: session.memberId, label: session.memberLabel });
}

/** A spore's type in one word, as its chip reads. */
export function sporeTypeWord(type: string): string {
  return SPORE_TYPE_WORDS[type] ?? type.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

const SPORE_TYPE_WORDS: Readonly<Record<string, string>> = {
  gotcha: 'Gotcha',
  bug_fix: 'Fix',
  decision: 'Decision',
  discovery: 'Discovery',
  trade_off: 'Trade-off',
  'cross-cutting': 'Cross-cutting',
  wisdom: 'Wisdom',
  pattern: 'Pattern',
  architecture: 'Architecture',
};

/** A spore's one line: the line written for agents, else the first line of its body. */
export function sporeLine(spore: Pick<TodaySpore, 'agentLine' | 'content'>): string {
  if (spore.agentLine !== null && spore.agentLine.trim() !== '') return spore.agentLine.trim();
  const first = spore.content.split('\n').map((line) => line.trim()).find((line) => line.length > 0) ?? '';
  return first.replace(/^[#>\-*\s]+/, '');
}

/** What a group of Myco's runs produced, as the timeline item's headline, with how many of them were cancelled. */
export function workHeadline(kind: OutcomeKind, runs: readonly WorkRun[]): string {
  const produced = runs.filter(hasRunOutput);
  const cancelled = runs.filter((run) => run.result === 'cancelled').length;
  if (produced.length > 0) return `${producedHeadline(kind, produced)}${cancelled === 0 ? '' : cancelled === 1 ? '; one run was cancelled' : `; ${cancelled} runs were cancelled`}`;
  const failed = runs.filter((run) => run.result === 'failed');
  if (failed.length > 0) return failedHeadline(kind, failed.length);
  return cancelled > 0 ? `${taskDoing(kindWords(kind))} was cancelled${cancelled > 1 ? ` ${times(cancelled)}` : ''}` : 'Myco checked and changed nothing';
}

function producedHeadline(kind: OutcomeKind, produced: readonly WorkRun[]): string {
  const spores = produced.reduce((sum, run) => sum + run.outcome.spores, 0);
  const sessions = produced.reduce((sum, run) => sum + run.outcome.sessions, 0);
  switch (kind) {
    case 'learn': return `Myco learned ${count(spores, 'spore')}${sessions > 0 ? ` from ${count(sessions, 'session')}` : ''}`;
    case 'seed': return `Myco learned ${count(spores, 'spore')} from the code`;
    case 'title': return `Myco titled and summarized ${count(Math.max(sessions, produced.length), 'session')}`;
    case 'map':
    case 'card':
    case 'spore-curation':
    case 'plan-curation':
      return `Myco ${kindWords(kind).did.toLowerCase()}${kind === 'card' && produced.length > 1 ? ` in ${count(produced.length, 'run')}` : ''}`;
  }
}

function failedHeadline(kind: OutcomeKind, runs: number): string {
  return `Myco couldn’t ${kind === 'title' ? `title and summarize ${runs === 1 ? 'a session' : count(runs, 'session')}` : taskVerb(kindWords(kind))}`;
}

/**
 * What to do about a run that failed, by what it was for and whether it kept anything; `opened` where the reader has
 * the run in front of them. It promises no later try: whether one comes is the schedule's to decide.
 */
export function failureNextStep(kind: OutcomeKind, keptOutput: boolean, opened = false): string {
  if (keptOutput) return 'What it saved is kept, so there’s nothing to do.';
  const where = opened ? '“What happened” below shows where it stopped' : 'Open the run to see where it stopped';
  switch (kind) {
    case 'learn': return `Its sessions can still be learned from in a later run. ${where}.`;
    case 'seed': return `Nothing was saved. ${where}${opened ? '. After that, run it again' : ', then run it again'}.`;
    case 'title': return 'The session keeps its first prompt as its name until a later run titles it.';
    case 'map': case 'card': case 'spore-curation': case 'plan-curation': return `${where}.`;
  }
}

/** Why a failing task's latest run failed, with the machine it was interrupted on where that is what ended it. */
export function failingWhy(item: Extract<AttentionItem, { kind: 'outcome_failed' }>): string {
  const interrupted = item.interruptionMachine === undefined ? null : interruptionWords(item.interruptionCode ?? 'run_interrupted_repeated', item.interruptionMachine);
  return interrupted ?? causeSentence(item.reason);
}

/** The cause of a failure as the rest of a sentence after "Why:", ending in a full stop. */
export function causeSentence(cause: string): string {
  const trimmed = cause.trim().replace(/\s+/g, ' ');
  if (trimmed === '') return 'no cause was recorded.';
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * Where a piece of work ran, one rule for every page. The server names a
 * machine only to the member it belongs to, so a name is always the viewer's
 * own machine: "on sirkirby-mbp". The viewer's own machine with no name reads
 * "on your machine", never the viewer's own name. Another member's machine
 * reads as theirs: "from Lin". `machine` is the same fact as a noun, for a
 * facts row or a failure note; `own` says it is the viewer's. Null when
 * neither a name nor a member is known;
 * never a machine's id.
 */
export function workPlace(
  machineName: string | null | undefined,
  member: { id: string; label: string | null } | null | undefined,
  viewerId: string | null,
): { line: string; machine: string; own: boolean } | null {
  const named = machineName?.trim() ?? '';
  if (named !== '') return { line: `on ${named}`, machine: named, own: true };
  if (member == null) return null;
  if (viewerId !== null && member.id === viewerId) return { line: 'on your machine', machine: OWN_UNNAMED, own: true };
  const who = member.id === MYCO_MEMBER_ID ? 'Myco' : memberLabel(member);
  return who === null ? null : { line: `from ${who}`, machine: `${who}’s machine`, own: false };
}

/** A machine of the viewer's that reported no name: said as missing, never as if it were a name. */
const OWN_UNNAMED = 'A machine of yours with no name';

const numbered = (words: string, index: number, total: number): string => (total === 1 ? words : `${words} (${index + 1})`);
/** A machine that reported no name and whose member is not known, numbered when there are several: never a made-up name. */
export const unnamedMachine = (index: number, total: number): string => numbered('A machine with no name', index, total);

/**
 * A machine as the capture panel names it. The server names a machine only to
 * the member it belongs to; to anyone else a machine reads as its member's
 * ("Lin’s machine", and Myco's own runtime "Myco’s machine"). A second of the
 * same member's reads "Another of Lin’s machines". The viewer's own machine with no
 * name says so ("A machine of yours with no name"), never the viewer's name. A machine of a member who has no name yet reads
 * "A teammate’s machine", and one with neither a name nor a member "A machine with no name", each numbered when there are more.
 * Never the machine's id.
 */
const YOU = '\u0000you';
export function machineNames(rows: readonly Pick<CaptureRow, 'machineId' | 'machineName' | 'member'>[], viewerId: string | null = null): Map<string, string> {
  const named = (row: Pick<CaptureRow, 'machineName'>) => row.machineName !== null && row.machineName.trim() !== '';
  const owner = (row: Pick<CaptureRow, 'member'>) => (row.member === null ? null : row.member.id === viewerId ? YOU : memberLabel(row.member));
  const anonymous = [...new Set(rows.filter((row) => !named(row) && row.member === null).map((row) => row.machineId))];
  const teammates = [...new Set(rows.filter((row) => !named(row) && row.member !== null && owner(row) === null).map((row) => row.machineId))];
  const names = new Map<string, string>();
  const perMember = new Map<string, number>();
  for (const row of rows) {
    if (names.has(row.machineId)) continue;
    const who = owner(row);
    if (named(row)) names.set(row.machineId, row.machineName!.trim());
    else if (who !== null) {
      const seen = perMember.get(who) ?? 0;
      perMember.set(who, seen + 1);
      names.set(row.machineId, who === YOU ? (seen === 0 ? OWN_UNNAMED : 'Another machine of yours with no name') : seen === 0 ? `${who}’s machine` : `Another of ${who}’s machines`);
    } else if (row.member !== null) names.set(row.machineId, numbered('A teammate’s machine', teammates.indexOf(row.machineId), teammates.length));
    else names.set(row.machineId, unnamedMachine(anonymous.indexOf(row.machineId), anonymous.length));
  }
  return names;
}

/** The words of one "Needs you" item. `projectName` names a Project by id, or null when the dashboard does not know it. */
export interface NeedsYouWords {
  retryTask?: { projectId: string; task: string };
  title: string;
  detail: string;
  action: { label: string; to: string } | null;
  /** The person to add to a project, or whose held work to dismiss, here. */
  held?: { memberId: string; projectId: string };
  /** The way to say no to it, where the product has one: a place to change what raises it, or a capability to turn off for a project. */
  decline?: Decline;
}

/**
 * Saying no to an item: a link to the setting that raises it; turning a named capability off for one project, here; or
 * turning off, for one project, whichever capability gates a failing task, named for that capability once it is read; or
 * dismissing one placement of people in projects, by its generation.
 */
export type Decline = { label: string; to: string } | { label: string; turnOff: { projectId: string; capability: string; done: string } }
  | { turnOffTask: { projectId: string; task: string; projectName: string } } | { dismiss: number };

/** A project's switches for what Myco does there. */
const capabilitiesOf = (projectId: string): string => `${projectPath(projectId, PROJECT_SETTINGS_SUFFIX)}#${PROJECT_SETTINGS_ANCHORS.capabilities}`;

/** Whether a server newer than this page sent the item: its kind, or what a failing job affects, is not one the page has words for. */
export const unknownItem = (item: AttentionItem): boolean => !Object.hasOwn(ATTENTION_CHECKS, item.kind) || (item.kind === 'job_failing' && !jobArea.has(item.affects));

const UNKNOWN_ITEM_WORDS: NeedsYouWords = { title: 'Myco needs attention. Refresh this page to see what it is.', detail: '', action: null };

type TookOver = Extract<AttentionItem, { kind: 'agent_took_over' }>;

/** One item in words. `loginWords` says what a login that took over is, where the reader knows. */
export function attentionWords(item: AttentionItem, now: number, projectName: (projectId: string) => string | null, loginWords: (item: TookOver) => string | null = () => null): NeedsYouWords {
  const inProject = (projectId: string) => {
    const name = projectName(projectId);
    return name === null ? 'In a project you can’t see here.' : `In ${name}.`;
  };
  if (unknownItem(item)) return UNKNOWN_ITEM_WORDS;
  switch (item.kind) {
    case 'repository_preparation_failed':
      return {
        retryTask: { projectId: item.projectId, task: item.task },
        title: `Repository preparation keeps failing in ${projectName(item.projectId) ?? 'a project'}`,
        detail: `${runErrorWords('repository_unprepared', null, item.failure)}${item.backoff && item.retryAt !== null ? ' Scheduled retries are slowed down.' : ''}${!item.backoff && !item.retrying || item.retryAt === null ? '' : item.retryAt > now ? ` Next retry in ${retryIn(item.retryAt, now)}.` : ' Another retry is due.'}`,
        action: { label: 'See the last attempt', to: runPath(item.projectId, item.runId) },
        decline: { label: 'Open this project’s switches', to: capabilitiesOf(item.projectId) },
      };
    case 'repository_missing':
      return repositoryNeededWords(item.projectId, projectName(item.projectId), item.codeMap);

    case 'backup_overdue':
      return {
        title: item.lastBackupAt === null ? 'No backup has completed yet' : `Last backup was ${agoWords(item.lastBackupAt, now)}`,
        detail: `Backups are set to run ${everyHours(item.intervalHours)}${item.lastBackupAt === null ? '.' : `; none has completed since ${dayWords(item.lastBackupAt, now)}.`}`,
        action: { label: 'Open backups', to: BACKUPS_ADDRESS },
        decline: { label: 'Change how often it runs', to: BACKUP_SCHEDULE_ADDRESS },
      };
    case 'storage_filling':
      return {
        title: item.reachesAt === null ? 'The database is at its size limit' : `The database reaches its size limit around ${dayWords(item.reachesAt, now)} at this rate`,
        detail: `It holds ${formatStorageBytes(item.sizeBytes)} of ${formatStorageBytes(item.limitBytes)}. ${item.reachesAt === null ? 'New sessions are not saved until it has room. Each machine keeps its own and sends them then.' : 'Once it is full, new sessions are not saved until it has room; each machine keeps its own.'}`,
        action: { label: 'See what holds the space', to: STORAGE_ADDRESS },
      };
    case 'outcome_failed':
      return {
        title: item.failures === 1 ? `${taskDoing(kindWords(item.outcome))} failed` : `${count(item.failures, runNoun(item.outcome), runNoun(item.outcome, 2))} failed`,
        detail: item.interruptionMachine !== undefined ? `${inProject(item.projectId)} ${failingWhy(item)}` : `${inProject(item.projectId)} ${failingWhy(item)} Nothing has succeeded since the first failure ${when(item.since, now)}.`,
        action: { label: 'See the last attempt', to: runPath(item.projectId, item.runId) },
        decline: { turnOffTask: { projectId: item.projectId, task: item.task, projectName: projectName(item.projectId) ?? 'this project' } },
      };
    case 'runs_without_audit':
      return {
        title: `${count(item.runs, 'task run')} of ${item.closed} ended without the agent’s account of its steps`,
        detail: `${inProject(item.projectId)} Their work couldn’t be checked, so they count as failed. The first was ${when(item.since, now)}.`,
        action: { label: 'See the latest one', to: runPath(item.projectId, item.runId) },
      };
    case 'job_failing': {
      const { title, meaning, action } = JOB_AREA_WORDS[item.affects];
      return {
        title,
        detail: `${meaning} The server has tried ${item.failures} times since ${clockOrDay(item.since, now)} and keeps trying. If this stays, report it with: ${item.jobs.join(', ')} (${item.reason}).`,
        action,
      };
    }
    case 'stored_files_failing':
      return {
        title: 'New sessions can’t be stored',
        detail: `The server hasn’t been able to write its stored files since ${clockOrDay(item.since, now)}; its last try was ${agoWords(item.latestAt, now)}. Each machine keeps its own sessions and sends them once this works. ${
          item.target === 'cloudflare' ? 'In Cloudflare, check that this server’s R2 bucket exists and that R2 is working.' : 'Check that the disk this server keeps its data on is there, has free space and can be written to.'} The error was ${item.reason}.`,
        action: null,
      };
    case 'search_index_behind': {
      const since = item.pendingSince ?? item.failingSince;
      return {
        title: 'Search is falling behind',
        detail: item.pendingBlobs > 0
          ? `${count(item.pendingBlobs, 'item')} ${item.pendingBlobs === 1 ? 'is' : 'are'} waiting to be searchable${since === null ? '' : ` since ${clockOrDay(since, now)}`}. Search still answers; new work takes longer to appear.`
          : `Its updates have failed${since === null ? '' : ` since ${clockOrDay(since, now)}`}. Search still answers; new work takes longer to appear.`,
        action: { label: 'See search upkeep', to: UPKEEP_ADDRESS },
      };
    }
    case 'transcripts_stopped':
      return {
        title: `${count(item.transcripts, 'transcript')} couldn’t be read`,
        detail: `${inProject(item.projectId)} ${transcriptStopWords(item)}`,
        action: null,
      };
    case 'records_set_aside': {
      const [newest] = item.newest;
      const one = item.sessions === 1;
      return {
        title: setAsideTitle(item.sessions),
        detail: `${setAsideMalformedWords(item.invalidJsonRecords)}${one ? 'It' : 'They'} may be missing turns. The member who captured ${one ? 'it' : 'each one'} sees how many records and why on its page.`,
        action: newest === undefined ? null : { label: one ? 'Open the session' : 'Open the latest', to: setAsideSessionPath(newest) },
      };
    }
    case 'runs_held_for_capability':
      return {
        title: `${count(item.runs, 'task')} ${item.runs === 1 ? 'is' : 'are'} waiting for a machine`,
        detail: `${HOLD_WORDS[item.capability] ?? 'No machine heard from lately can run them.'} Waiting since ${clockOrDay(item.since, now)}.`,
        action: { label: 'Open Runners', to: RUNNERS_PATH },
      };
    case 'no_worker':
      return {
        title: 'No machine is running Myco’s work',
        detail: `${count(item.runs, 'task')} ${item.runs === 1 ? 'is' : 'are'} waiting${item.since === null ? '' : ` since ${clockOrDay(item.since, now)}`}. ${item.lastContactAt === null ? 'No machine has checked in yet.' : `A machine last checked in ${agoWords(item.lastContactAt, now)}.`}`,
        action: { label: 'Open Runners', to: RUNNERS_PATH },
      };
    case 'agent_work_stopped': {
      const reasons = item.runners.map((runner) => runner.passed.map((candidate) => candidate.words).join(' ') || `No agent this server uses can run on ${runner.name}.`);
      return {
        title: `${capitalized(listed(item.tasks.map((task) => taskWords(task).doing)))} can’t run on any runner`,
        detail: `${item.runs > 0 ? `${count(item.runs, 'task')} ${item.runs === 1 ? 'is' : 'are'} waiting` : 'Work is waiting'} ${sinceWords(item.since, now)}. ${reasons.join(' ')}`,
        action: { label: 'Open Agents', to: AGENTS_ADDRESS },
      };
    }
    case 'agent_took_over': {
      const named = (agent: string, login: string) => (item.from === item.to ? `${harnessLabel(agent)} (${login})` : harnessLabel(agent));
      const [from, to] = [named(item.from, item.fromLogin), named(item.to, item.toLogin)];
      const login = loginWords(item);
      return {
        title: item.since === null ? `${to} has taken over from ${from} on ${item.runnerName}` : `${to} took over from ${from} on ${item.runnerName} ${whenWithTime(item.since, now)}`,
        detail: `${item.words} Work now uses ${item.toLogin}, ${login === null ? '' : `${login}, `}instead of ${item.fromLogin}. This is for ${listed(item.tasks.map((task) => taskWords(task).doing))}.`,
        action: { label: 'Open Agents', to: AGENTS_ADDRESS },
      };
    }
    case 'access_key_expiring':
      return {
        title: `${item.label === null ? 'An access key' : `Access key “${item.label}”`} expires ${inDays(item.expiresAt, now)}`,
        detail: `${inProject(item.projectId)} Whatever uses it stops working then.`,
        action: { label: 'Open access keys', to: `${projectPath(item.projectId, PROJECT_SETTINGS_SUFFIX)}#${PROJECT_SETTINGS_ANCHORS.accessKeys}` },
      };
    case 'run_body_stuck': {
      const [oldest] = item.bodies;
      const one = item.bodies.length === 1 && !item.hasMore;
      return {
        title: one ? 'Text from a past run can’t be moved to storage' : `${item.hasMore ? 'More than ' : ''}${item.bodies.length} pieces of text from past runs can’t be moved to storage`,
        detail: `Failing ${sinceWords(oldest!.since, now)}, starting with run ${oldest!.runId}. The text is safe where it is, and Myco keeps trying.`,
        action: null,
      };
    }
    case 'member_naming_failed': {
      const [latest] = item.members;
      const one = item.members.length === 1 && !item.hasMore;
      return {
        title: one ? 'A member’s name couldn’t be saved' : `${item.hasMore ? 'More than ' : ''}${item.members.length} members’ names couldn’t be saved`,
        detail: one
          ? `Saving it failed at sign-in ${latest!.failures === 1 ? 'once' : `${latest!.failures} times`}, most recently ${agoWords(latest!.lastFailedAt, now)}. Their sign-in still worked, and Myco tries again the next time they sign in.`
          : `Most recently ${agoWords(latest!.lastFailedAt, now)}. Their sign-ins still worked, and Myco tries again the next time each of them signs in.`,
        action: null,
      };
    }
    case 'people_placed':
      return { title: placedWords(item), detail: placementDetail(item), action: { label: 'Review', to: PLACEMENT_PATH }, decline: { dismiss: item.generation } };
    case 'people_in_no_project':
      return { title: `${count(item.people, 'person is', 'people are')} in no project`, detail: 'A member sees only the projects they are in, so they see none yet. Add them to the projects they work on.', action: { label: 'Add to a project', to: PLACEMENT_PATH } };
    case 'person_held':
      return {
        title: `${memberLabel({ id: item.memberId, label: item.memberLabel }) ?? 'A teammate'} isn’t in ${item.projectName}, so their work there is held`,
        detail: `Held ${sinceWords(item.since, now)}. Their machine keeps it for up to ${HELD_CAPTURE_TTL_DAYS} days, and only up to a limit. Once you add them, it arrives as they work there, within about an hour, or at once when they run myco member join in the folder.`,
        action: null, held: { memberId: item.memberId, projectId: item.projectId },
      };
    case 'unreadable_secrets':
      return {
        title: item.paused,
        detail: `Myco hides stored keys in captured text, and can’t open these: ${item.slots.join(', ')}. ${item.action}`,
        action: { label: 'Open Connections', to: STORED_KEYS_ADDRESS },
      };
    case 'quick_jobs_held': {
      const words = quickJobsHoldWords(item.hold);
      return {
        title: 'Quick jobs are held',
        detail: `${words.reason} Until it’s fixed, session titles and summaries wait and nothing is sent. ${words.fix}`,
        action: { label: words.action, to: words.to },
      };
    }
    case 'decision_provider_held': {
      const { label } = DECISION_PROVIDER_WORDS[item.provider];
      const meanwhile = item.answering === null ? 'No decision model answers until then.' : `${DECISION_PROVIDER_WORDS[item.answering].label} answers meanwhile.`;
      return {
        title: `${label} is held`,
        detail: `Myco stopped asking it because ${decisionHoldWords(item.reason)}. ${meanwhile} ${item.needsKey ? 'Store a TypeSafe API key to use it again.' : 'Myco tries it again by itself.'}`,
        action: { label: 'Open Decision models', to: DECISION_MODELS_ADDRESS },
      };
    }
    case 'schema_mismatch':
      return {
        title: 'The server and its database disagree',
        detail: item.found === null
          ? 'The database doesn’t say which version it holds, so some pages may fail.'
          : `The database holds version ${item.found}; this server expects ${item.expected}. Some pages may fail until they match. Whoever runs this server updates it, or its database, so they match.`,
        action: null,
      };
    case 'harness_needs_repair':
      return {
        title: HARNESS_REPAIR_TITLE[item.state](harnessLabel(item.harness), item.machineName ?? 'a machine'),
        detail: item.action,
        action: null,
      };
    case 'harness_capture_silent':
      return {
        title: `${harnessLabel(item.harness)} stopped appearing on ${item.machineName ?? 'a machine'}`,
        detail: `Its last session arrived ${agoWords(item.lastCapturedAt, now)}, although the machine was active ${agoWords(item.lastMachineActivityAt, now)}. Open ${harnessLabel(item.harness)} there and check its Myco hooks.`,
        action: null,
      };
  }
}

const HARNESS_REPAIR_TITLE: Readonly<Record<Extract<AttentionItem, { kind: 'harness_needs_repair' }>['state'], (harness: string, machine: string) => string>> = {
  binary_missing: (harness, machine) => `Myco’s ${harness} command is missing on ${machine}`,
  unwritable: (harness, machine) => `Myco can’t update ${harness} on ${machine}`,
  trust_required: (harness, machine) => `${harness} needs approval on ${machine}`,
  repair_failed: (harness, machine) => `Myco couldn’t repair ${harness} on ${machine}`,
};


/** The viewer's own machine a repository sits on, by the name they gave it. */
export const repositoryMachine = (item: Pick<UncapturedRootItem, 'machineName'>): string => item.machineName?.trim() || 'your machine';

/** What a waiting repository is called: its folder name, with the folder it lies in where another one shares the name. */
export const waitingName = (item: Pick<UncapturedRootItem, 'label' | 'within'>): string => item.within === null ? item.label : `${item.label} in ${item.within}`;

const REASON_WORDS: Readonly<Record<UncapturedReason, (machine: string) => string>> = {
  outside_folders: (machine) => `It’s outside the folders ${machine} captures.`,
  no_remote: () => 'It has no git remote, so Myco can’t tell which project it belongs to.',
  auto_create_off: () => 'No project holds it yet, and only an admin can start a new one.',
  archived: () => 'The project it belongs to is archived. An admin can restore it from Projects.',
  refused: () => 'Myco couldn’t add it to a project.',
};

const HELD_WORDS: Readonly<Record<HeldState, (machine: string) => string>> = {
  held: (machine) => `What agents do there is kept on ${machine} for ${HELD_CAPTURE_TTL_DAYS} days, and arrives once it’s connected.`,
  full: (machine) => `${capitalized(machine)} has kept all it can; newer work there isn’t being kept.`,
  expired: () => `Work there older than ${HELD_CAPTURE_TTL_DAYS} days wasn’t kept.`,
};

const capitalized = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** One repository the viewer's own machine is not capturing yet: what it is, why, what its machine keeps meanwhile, and when its machine last met it. */
export interface RepositoryWords {
  title: string;
  detail: string;
  held: string;
  seen: string;
  /** A machine still keeping everything is a warning; one that has stopped keeping anything new is losing work. */
  tone: 'warn' | 'bad';
}

export function repositoryWords(item: UncapturedRootItem, now: number): RepositoryWords {
  const machine = repositoryMachine(item);
  return {
    title: `${waitingName(item)} isn’t being captured yet`,
    detail: REASON_WORDS[item.reason](machine),
    held: HELD_WORDS[item.held](machine),
    seen: `${count(item.misses, 'session')} on ${machine} so far, most recently ${agoWords(item.lastSeenAt, now)}.`,
    tone: item.held === 'held' ? 'warn' : 'bad',
  };
}

type Placed = Pick<Extract<AttentionItem, { kind: 'people_placed' }>, 'people' | 'projects' | 'unresolved' | 'endedSignIns' | 'endedCodes'>;

/** What placing people in projects came to, in one line. */
export const placedWords = ({ people, projects }: Placed): string =>
  people === 0 ? 'Myco placed nobody in a project' : `Myco placed ${count(people, 'person', 'people')} in ${count(projects, 'project')}`;

/** How it placed them, what it left and what it ended, naming only what there was. */
export function placementDetail({ people, unresolved, endedSignIns, endedCodes }: Placed): string {
  const ended = [...(endedSignIns > 0 ? [count(endedSignIns, 'earlier sign-in')] : []), ...(endedCodes > 0 ? [count(endedCodes, 'unused code')] : [])];
  return [
    people === 0 ? 'It found no recorded work to place anyone by.' : 'It used the work each person had already recorded.',
    ...(unresolved === 0 ? [] : [`${count(unresolved, 'record')} couldn’t be matched to a person.`]),
    ...(ended.length === 0 ? [] : [`${endedSignIns > 0 ? 'Every machine needs a new sign-in: ' : ''}${listed(ended)} ${endedSignIns + endedCodes === 1 ? 'was' : 'were'} ended.`]),
  ].join(' ');
}

/** What a person notices while the server's own jobs for one thing keep failing, what still holds, and where to look. */
const JOB_AREA_WORDS: Readonly<Record<JobArea, { title: string; meaning: string; action: NeedsYouWords['action'] }>> = {
  conversations: { title: 'New conversations may be missing from their sessions', meaning: 'What agents send is saved, and appears once this works.', action: null },
  titles: { title: 'New sessions may stay untitled', meaning: 'They get their titles once this works.', action: null },
  learning: { title: 'Myco may not be learning from new sessions', meaning: 'The sessions are kept, and are learned from once this works.', action: null },
  search: { title: 'Search may miss recent work', meaning: 'Earlier work is still found.', action: { label: 'See search upkeep', to: UPKEEP_ADDRESS } },
  work: { title: 'Myco’s own work may not start on time', meaning: 'What is waiting keeps its place.', action: null },
  figures: { title: 'Some figures may be out of date', meaning: 'Counts, costs and estimates can lag; the sessions themselves are not affected.', action: null },
  cleanup: { title: 'Old records are not being cleared', meaning: 'Nothing is lost, and the database keeps space it could give back.', action: { label: 'See what holds the space', to: STORAGE_ADDRESS } },
  deletion: { title: 'Deleted sessions are not fully removed yet', meaning: 'They are gone from every list, and some of their records remain until this works.', action: null },
  access: { title: 'Expired access is not being cleared', meaning: 'An expired key or invitation is still refused; its record stays until this works.', action: null },
  backups: { title: 'Automatic backup work is failing', meaning: 'Check that a recent backup exists.', action: { label: 'See backups', to: BACKUPS_ADDRESS } },
  checks: { title: 'Automatic database checks are not running', meaning: 'The database is still in use, unchecked.', action: { label: 'See upkeep', to: UPKEEP_ADDRESS } },
  releases: { title: 'Release states may be out of date', meaning: 'Sessions keep the state they had.', action: null },
};

/** What each attention check reads, for the line naming the checks that could not be read. It names every kind this page knows. */
export const ATTENTION_CHECKS: Readonly<Record<AttentionKind, string>> = {
  repository_missing: 'project repositories',
  repository_preparation_failed: 'repository preparation',
  backup_overdue: 'backups',
  storage_filling: 'how full the database is',
  job_failing: 'the server’s own jobs',
  stored_files_failing: 'stored files',
  outcome_failed: 'Myco’s work',
  runs_without_audit: 'agents’ accounts of their work',
  search_index_behind: 'search',
  transcripts_stopped: 'transcripts',
  records_set_aside: 'records set aside',
  runs_held_for_capability: 'waiting tasks',
  no_worker: 'machines',
  agent_work_stopped: 'agents on runners',
  agent_took_over: 'agents on runners',
  access_key_expiring: 'access keys',
  member_naming_failed: 'member names',
  run_body_stuck: 'saved run text',
  people_placed: 'who is in which project',
  people_in_no_project: 'people in no project',
  person_held: 'work held for people outside a project',
  schema_mismatch: 'the database',
  unreadable_secrets: 'stored keys',
  quick_jobs_held: 'quick jobs',
  decision_provider_held: 'decision models',
  harness_needs_repair: 'installed agents',
  harness_capture_silent: 'agent capture',
};

const HOLD_WORDS: Readonly<Record<string, string>> = {
  [REPOSITORY_CHECKOUT_CAPABILITY]: 'They need a machine that can read the repository, and none heard from lately can.',
  [REPOSITORY_DIGESTS_CAPABILITY]: 'They need an up-to-date machine; the machines heard from lately are too old to run them.',
};

function everyHours(hours: number): string {
  if (hours % 24 === 0) return hours === 24 ? 'every day' : `every ${hours / 24} days`;
  return hours === 1 ? 'every hour' : `every ${hours} hours`;
}

function clockOrDay(at: number, now: number): string {
  return when(at, now).replace(/^at /, '');
}

function inDays(at: number, now: number): string {
  const days = Math.ceil((at - now) / DAY);
  if (days <= 0) return 'today';
  if (days === 1) return 'tomorrow';
  return `in ${days} days`;
}

/** Sessions whose transcripts were read lately and set conversation records aside, said as one sentence's subject and verb. */
export function setAsideTitle(sessions: number): string {
  return `${count(sessions, 'session')} with a transcript read in the last 7 days ${sessions === 1 ? 'has' : 'have'} records read and not shown in full`;
}

export function setAsideMalformedWords(records: number): string {
  return records > 0 ? `Myco skipped ${count(records, 'malformed record')}. ` : '';
}

/** Administrators can open the session. Its transcript counts are visible only to the members who uploaded those transcripts. */
export function setAsideSessionPath(session: { projectId: string; sessionId: string }): string {
  return projectPath(session.projectId, `/sessions/${encodeURIComponent(session.sessionId)}`);
}

/** A stopped recording's latest known cause, with no transcript content. */
export function transcriptStopWords(item: Extract<AttentionItem, { kind: 'transcripts_stopped' }>): string {
  const diagnostic = item.latestDiagnostic;
  if (diagnostic?.subreason === 'incomplete_tail') return 'The session ended while its last transcript record was still incomplete. The earlier records Myco could read are shown. Reading continues automatically if the rest arrives. To send any remaining capture, run myco member drain on the machine that captured the session.';
  const followUp = 'Update Myco to get the latest transcript fixes. If reading stays stopped, report this problem. Their sessions are missing what the transcript held.';
  const causes: Record<string, string> = {
    malformed_lines: 'Several records could not be read',
    event_not_stored: 'A record could not be saved',
    no_progress: 'Reading could not move past a record',
    event_refused: 'A record was not accepted',
    blob_absent: 'Part of the stored transcript is missing',
    record_too_large: 'A record is too large to read',
  };
  if (diagnostic === undefined) {
    const reason = ['blob_absent', 'record_too_large', 'event_refused'].find((key) => item.reasons[key]);
    return `${reason === undefined ? 'The reason was not recorded' : causes[reason]}. ${followUp}`;
  }
  const kinds: Record<string, string> = {
    user: 'user message', assistant: 'assistant message', attachment: 'attachment', tool_result: 'tool result',
    response_item: 'conversation record', event_msg: 'conversation event', session_meta: 'session details',
    turn_context: 'turn details', system: 'system message', progress: 'progress record',
    prompt: 'prompt', response: 'reply', 'tool.use': 'tool call', 'tool.failure': 'failed tool call', 'plan.snapshot': 'plan',
  };
  const kind = kinds[diagnostic.lineKind];
  const cause = causes[diagnostic.branch] ?? 'The transcript could not be read';
  return `${cause}${kind === undefined ? '' : ` (${kind})`}. The stored transcript is kept. ${followUp}`;
}

/** The same repository requirement in Needs you and Get started. */
export function repositoryNeededWords(projectId: string, name: string | null, codeMap = true): NeedsYouWords {
  return {
    title: codeMap ? `Connect ${name ?? 'this project'}’s repository so Myco can map its code` : `Connect ${name ?? 'this project'}’s repository so Myco can run its code tasks`,
    detail: codeMap ? 'Code map is turned on, but it cannot run until a repository is connected.' : 'Code tasks are turned on, but they cannot run until a repository is connected.',
    action: { label: 'Connect repository', to: projectRepositoryPath(projectId, true) },
    decline: codeMap
      ? { label: 'Turn the code map off', turnOff: { projectId, capability: 'canopy', done: `The code map is off for ${name ?? 'this project'}.` } }
      : { label: 'Turn its code tasks off', to: capabilitiesOf(projectId) },
  };
}

/** A machine's own report of its installed tools. */
export function harnessHealthWords(fact: MachineHarnessHealth): string {
  const harness = harnessLabel(fact.id);
  const machine = fact.machineName ?? 'a machine';
  if (fact.state === 'held_elsewhere') return harnessToolsElsewhere(harness, machine, fact.toolsDeployment);
  if (fact.state === 'ready') return `${harness}'s Myco tools on ${machine} are set up`;
  if (fact.state === 'trust_required' && !ranSinceHookRepair(fact)) return `${harness}'s Myco tools on ${machine} are set up and waiting for its first run`;
  return `${harness} on ${machine}: ${fact.action!}`;
}

/** The remaining retry delay in words, rounded as every other wait on the dashboard is. */
function retryIn(at: number, now: number): string {
  return count(...untilUnits(at - now));
}
