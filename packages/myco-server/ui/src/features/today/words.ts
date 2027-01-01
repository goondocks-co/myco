import { count } from '@goondocks/myco-shared/count-words';
import { ranSinceHookRepair } from '@goondocks/myco-shared/hook-trust';
/**
 * Today's words: every sentence the page shows, built from the numbers the
 * server answers. Nothing here names a mechanism or shows an id; a run reads
 * as what it produced, a machine by its name, and the account Myco's own work
 * signs in as reads "Myco".
 */
import { kindWords, times } from '../work/words';
import { taskDoing, taskVerb } from '@goondocks/myco-shared/task-words';
import { harnessToolsElsewhere } from '@goondocks/myco-shared/setup-guidance';
import { HELD_CAPTURE_TTL_DAYS, UNASKED_CAPTURE_TTL_DAYS } from '@goondocks/myco-shared/member-protocol';
import { harnessLabel } from '../../lib/harness';
import { memberLabel } from '../../lib/member-name';
import { hasRunOutput } from './timeline';
import type { MachineHarnessHealth, CaptureRow, HeldState, OutcomeKind, TodaySession, TodaySpore, UncapturedReason, UncapturedRootItem, WorkRun } from './wire';
import { agoWords, clockWords } from '@goondocks/myco-shared/time-words';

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

/** The viewer's own machine a repository sits on, by the name they gave it. */
export const repositoryMachine = (item: Pick<UncapturedRootItem, 'machineName'>): string => item.machineName?.trim() || 'your machine';

/** Whether only sessions wait on the machine, with no folder of the repository left to capture. */
export const folderGone = (item: Pick<UncapturedRootItem, 'reason'>): boolean => item.reason === 'folder_gone';

/** What a waiting repository is called: its folder name, with the folder it lies in where another one shares the name. */
export const waitingName = (item: Pick<UncapturedRootItem, 'label' | 'within'>): string => item.within === null ? item.label : `${item.label} in ${item.within}`;

const REASON_WORDS: Readonly<Record<UncapturedReason, (machine: string) => string>> = {
  outside_folders: (machine) => `It’s outside the folders ${machine} captures.`,
  no_remote: () => 'It has no git remote, so Myco can’t tell which project it belongs to.',
  auto_create_off: () => 'No project holds it yet, and only an admin can start a new one.',
  archived: () => 'The project it belongs to is archived. An admin can restore it from Projects.',
  refused: () => 'Myco couldn’t add it to a project.',
  folder_gone: (machine) => `The folders they ran in on ${machine} are no longer there, and no project of yours holds this repository.`,
};

const HELD_WORDS: Readonly<Record<HeldState, (machine: string) => string>> = {
  held: (machine) => `What agents do there is kept on ${machine} for ${HELD_CAPTURE_TTL_DAYS} days, and arrives once it’s connected.`,
  full: (machine) => `${capitalized(machine)} has kept all it can; newer work there isn’t being kept.`,
  expired: () => `Work there older than ${HELD_CAPTURE_TTL_DAYS} days wasn’t kept.`,
};

export const capitalized = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** One repository the viewer's own machine is not capturing yet: what it is, why, what its machine keeps meanwhile, and when its machine last met it. */
export interface RepositoryWords {
  title: string;
  detail: string;
  held: string;
  seen: string | null;
  /** A machine still keeping everything is a warning; one that has stopped keeping anything new is losing work. */
  tone: 'warn' | 'bad';
}

export function repositoryWords(item: UncapturedRootItem, now: number): RepositoryWords {
  const machine = repositoryMachine(item);
  if (folderGone(item)) return {
    title: `${count(item.misses, 'session')} of ${item.label} ${item.misses === 1 ? 'has' : 'have'} no project to go to`,
    detail: REASON_WORDS[item.reason](machine),
    held: `${capitalized(machine)} keeps them for ${UNASKED_CAPTURE_TTL_DAYS} days, and sends them once the repository is connected.`,
    seen: null,
    tone: 'warn',
  };
  return {
    title: `${waitingName(item)} isn’t being captured yet`,
    detail: REASON_WORDS[item.reason](machine),
    held: HELD_WORDS[item.held](machine),
    seen: `${count(item.misses, 'session')} on ${machine} so far, most recently ${agoWords(item.lastSeenAt, now)}.`,
    tone: item.held === 'held' ? 'warn' : 'bad',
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
