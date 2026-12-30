/**
 * Signals in words: what each says, and where its step is taken. The server decides which signals are open, how each
 * stands and which step ends it; nothing here does.
 */
import { DECISION_PROVIDER_WORDS, decisionHoldWords } from '@goondocks/myco-shared/decision-words';
import { HELD_CAPTURE_TTL_DAYS } from '@goondocks/myco-shared/member-protocol';
import { REPOSITORY_CHECKOUT_CAPABILITY, REPOSITORY_DIGESTS_CAPABILITY } from '@goondocks/myco-shared/repository';
import { budgetNeeded } from '@goondocks/myco-shared/budget-status';
import { interruptionWords } from '@goondocks/myco-shared/run-control';
import { QUEUE_REASON_WORDS } from '@goondocks/myco-shared/runner-fleet';
import { serverCommand, serverTarget } from '@goondocks/myco-shared/server-update-words';
import { SIGNAL_CHECKS, type Signal } from '@goondocks/myco-shared/signals';
import { taskDoing, taskWords } from '@goondocks/myco-shared/task-words';
import { agoWords, dateTimeWords, dayWords } from '@goondocks/myco-shared/time-words';
import { jobArea, type JobArea } from '@goondocks/myco-shared/vocabulary';
import { formatStorageBytes, untilUnits } from '../../lib/format';
import { harnessLabel } from '../../lib/harness';
import { memberLabel } from '../../lib/member-name';
import { quickJobsHoldWords } from '../../lib/quick-jobs-hold';
import {
  AGENTS_ADDRESS, BACKUP_SCHEDULE_ADDRESS, BACKUPS_ADDRESS, CHECK_SCHEDULE_ADDRESS, DECISION_MODELS_ADDRESS, DIAGNOSTICS_ADDRESS, HEALTH_PATH, PLACEMENT_PATH, PROJECT_SETTINGS_ANCHORS,
  PROJECT_SETTINGS_SUFFIX, projectPath, projectRepositoryPath, RUNNERS_PATH, runPath, SEARCH_MODEL_ADDRESS, SERVER_UPDATES_ADDRESS, STORAGE_ADDRESS, STORED_KEYS_ADDRESS, UPKEEP_ADDRESS,
} from '../../routes/nav';
import { capabilityWords, CHECK_TITLES, failedAttemptWords, findingWords, outcomeWords } from '../admin/health/words';
import { capitalized, causeSentence, count, listed, sinceWords, when, whenWithTime } from '../today/words';
import { kindWords, runErrorWords, runNoun } from '../work/words';

const DAY = 24 * 60 * 60_000;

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
 * turning off, for one project, whichever capability gates a failing task, named for that capability once it is read.
 */
export type Decline = { label: string; to: string } | { label: string; turnOff: { projectId: string; capability: string; done: string } }
  | { turnOffTask: { projectId: string; task: string; projectName: string } };

/** A project's switches for what Myco does there. */
const capabilitiesOf = (projectId: string): string => `${projectPath(projectId, PROJECT_SETTINGS_SUFFIX)}#${PROJECT_SETTINGS_ANCHORS.capabilities}`;

/** Whether a server newer than this page sent the item: its kind, or what a failing job affects, is not one the page has words for. */
export const unknownItem = (item: Signal): boolean => !Object.hasOwn(SIGNAL_CHECKS, item.kind) || (item.kind === 'job_failing' && !jobArea.has(item.area));

const UNKNOWN_ITEM_WORDS: NeedsYouWords = { title: 'Myco needs attention. Refresh this page to see what it is.', detail: '', action: null };

type TookOver = Signal<'agent_took_over'>;

/** Where the file to attach to a report is made. */
const OPEN_DIAGNOSTICS: NeedsYouWords['action'] = { label: 'Open diagnostics, on Health', to: DIAGNOSTICS_ADDRESS };

/** Whether Myco's own repair of it did not work and is handed to a person. */
const handedOver = (item: Signal): boolean => item.standing === 'needs_person';

/** Whether what is left for a person is to start the work again. */
const asksToTryAgain = (item: Signal): boolean => item.standing === 'needs_person' && item.step === 'try_again';

/** One item in words. `loginWords` says what a login that took over is, where the reader knows. */
export function signalWords(item: Signal, now: number, projectName: (projectId: string) => string | null, loginWords: (item: TookOver) => string | null = () => null): NeedsYouWords {
  const inProject = (projectId: string) => {
    const name = projectName(projectId);
    return name === null ? 'In a project you can’t see here.' : `In ${name}.`;
  };
  if (unknownItem(item)) return UNKNOWN_ITEM_WORDS;
  switch (item.kind) {
    case 'repository_preparation_failed':
      return {
        ...(asksToTryAgain(item) ? { retryTask: { projectId: item.projectId, task: item.task } } : {}),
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
    case 'backup_failed':
      return {
        title: 'The last automatic backup failed',
        detail: failedAttemptWords(item, item.form),
        action: { label: 'See why, in Backups', to: BACKUPS_ADDRESS },
        decline: { label: 'Change how often it runs', to: BACKUP_SCHEDULE_ADDRESS },
      };
    case 'store_check': {
      const title = CHECK_TITLES[item.check];
      const rerun = item.rerunning ? ' A new check is running now.' : '';
      return {
        title: item.state === 'findings' ? `${title} found a problem` : `${title} didn’t finish`,
        detail: item.state === 'findings'
          ? `${findingWords(item.findingCode ?? undefined)} Found ${dateTimeWords(item.finishedAt ?? item.startedAt)}; what it found is listed under Upkeep.${rerun}`
          : `${outcomeWords(item, false)}${rerun}`,
        action: { label: 'See what it found, and run it again', to: UPKEEP_ADDRESS },
        decline: { label: 'Change when it runs', to: CHECK_SCHEDULE_ADDRESS },
      };
    }
    case 'server_update':
      return {
        title: UPDATE_OUTCOMES[item.outcome][0],
        detail: `The update to ${item.release} ${UPDATE_OUTCOMES[item.outcome][1]}. Run ${serverCommand('update', serverTarget(item.target))} on the machine that keeps this server up to date.`,
        action: { label: 'See the update, on Health', to: SERVER_UPDATES_ADDRESS },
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
        detail: item.interruptionMachine !== undefined ? `${inProject(item.projectId)} ${failingWhy(item)}` : `${inProject(item.projectId)} ${failingWhy(item)} The first failure was ${when(item.since, now)}.`,
        ...(asksToTryAgain(item) ? { retryTask: { projectId: item.projectId, task: item.task } } : {}),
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
      const { title, meaning, action } = JOB_AREA_WORDS[item.area];
      const longest = item.jobs[0]!;
      return {
        title,
        detail: `${meaning} The server has tried ${longest.failures} times since ${clockOrDay(longest.since, now)}${handedOver(item) ? ` without success. Report it with: ${item.jobs.map(({ job, reason }) => `${job} (${reason})`).join(', ')}. The diagnostics file on Health has the rest` : ' and tries again by itself'}.`,
        action: action ?? (handedOver(item) ? OPEN_DIAGNOSTICS : null),
      };
    }
    case 'stored_files_failing':
      return {
        title: 'New sessions can’t be stored',
        detail: `The server hasn’t been able to write its stored files since ${clockOrDay(item.since, now)}; its last try was ${agoWords(item.latestAt, now)}. Each machine keeps its own sessions and sends them once this works. ${
          item.target === 'cloudflare' ? 'In Cloudflare, check that this server’s R2 bucket exists and that R2 is working.' : 'Check that the disk this server keeps its data on is there, has free space and can be written to.'} The error was ${item.reason}.`,
        action: null,
      };
    case 'search_index_behind':
      return {
        title: item.cause === 'text_waiting' ? 'Search is falling behind' : 'Search by meaning isn’t being updated',
        detail: `${item.cause === 'text_waiting' ? `${count(item.count, 'item')} ${item.count === 1 ? 'is' : 'are'} waiting to be searchable` : 'Its updates have failed'} since ${clockOrDay(item.since, now)}. Search still answers; new work takes longer to appear.`,
        action: !handedOver(item) ? { label: 'See search upkeep', to: UPKEEP_ADDRESS }
          : item.cause === 'updates_failing' ? { label: 'Check the search model', to: SEARCH_MODEL_ADDRESS } : OPEN_DIAGNOSTICS,
      };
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
        detail: `Myco couldn’t place every record in ${one ? 'its transcript' : 'their transcripts'}. ${setAsideMalformedWords(item.invalidJsonRecords)}The member who captured ${one ? 'it' : 'each one'} sees how many records and why on its page.`,
        action: newest === undefined ? null : { label: one ? 'Open the session' : 'Open the latest', to: setAsideSessionPath(newest) },
      };
    }
    case 'runs_held_for_capability':
      return {
        title: `${count(item.runs, 'task')} ${item.runs === 1 ? 'is' : 'are'} waiting for a machine`,
        detail: `${HOLD_WORDS[item.capability] ?? 'No machine heard from lately can run them.'} Waiting since ${clockOrDay(item.since, now)}.`,
        action: { label: 'Open Runners', to: RUNNERS_PATH },
      };
    case 'work_untaken': {
      const waiting = `${capitalized(listed(item.tasks.map((task) => taskWords(task).doing)))} ${item.tasks.length === 1 ? 'has' : 'have'} waited since ${clockOrDay(item.since, now)}${item.projects === 1 ? '' : ` in ${item.projects} projects`}.`;
      return {
        title: item.reason === 'no_runner' ? 'No machine is running Myco’s work' : 'Myco’s work is waiting for a machine',
        detail: `${waiting} ${item.reason !== 'no_runner' ? QUEUE_REASON_WORDS[item.reason] : item.lastContactAt === null ? 'No machine has checked in yet.' : `A machine last checked in ${agoWords(item.lastContactAt, now)}.`}`,
        action: item.standing === 'needs_person' && item.step === 'choose_agents' ? { label: 'Open Agents', to: AGENTS_ADDRESS }
          : item.standing === 'needs_person' && item.step === 'report_fault' ? OPEN_DIAGNOSTICS : { label: 'Open Runners', to: RUNNERS_PATH },
      };
    }
    case 'login_ending':
      return {
        title: `${item.login} ${item.within === 'ended' ? 'has ended' : `ends ${inDays(item.endsAt, now)}`}`,
        detail: `${listed(item.agents.map(harnessLabel))} ${item.agents.length === 1 ? 'uses' : 'use'} it for Myco’s work. ${item.within === 'ended' ? 'Give it a new one.' : 'Give it a new one before then, so the work goes on.'}`,
        action: { label: 'Open Agents', to: AGENTS_ADDRESS },
      };
    case 'budget_reached':
      return {
        title: 'The work budget is used up for now',
        detail: `$${item.spentUsd.toFixed(2)} of $${item.dailyUsd.toFixed(2)} is spent in the last 24 hours. Automatic work goes on as earlier spending leaves that window.`,
        action: { label: 'Open Agents', to: AGENTS_ADDRESS },
      };
    case 'budget_holds_work': {
      const { doing } = taskWords(item.task);
      return item.reason === 'budget_too_small'
        ? {
          title: `The work budget is too small for ${doing}`,
          detail: `One run needs a daily budget of at least ${budgetNeeded(item.requiredUsd!)}, and it is $${item.dailyUsd.toFixed(2)}, so waiting doesn’t help.`,
          action: { label: 'Change the budget', to: AGENTS_ADDRESS },
        }
        : { title: `${capitalized(doing)} waits for room in the budget`, detail: 'It starts as earlier spending leaves the last 24 hours.', action: null };
    }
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
      return { title: placedWords(item), detail: placementDetail(item), action: { label: 'Review', to: PLACEMENT_PATH } };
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
        detail: `Myco stopped asking it because ${decisionHoldWords(item.reason)}. ${meanwhile} ${item.needsKey ? 'Store a TypeSafe API key to use it again.' : handedOver(item) ? 'It hasn’t worked for a day. Check the service it runs on.' : 'Myco tries it again by itself.'}`,
        action: { label: 'Open Decision models', to: DECISION_MODELS_ADDRESS },
      };
    }
    case 'setup_incomplete':
      return {
        title: 'Not everything this server runs itself is set up',
        detail: `Missing: ${listed(item.missing.map((capability) => capabilityWords({ capability, label: capability })))}.`,
        action: { label: 'Open Health', to: HEALTH_PATH },
      };
    case 'schema_mismatch':
      return {
        title: 'The server and its database disagree',
        detail: item.found === null
          ? 'The database doesn’t say which version it holds, so some pages may fail.'
          : `The database holds version ${item.found}; this server expects ${item.expected}. Some pages may fail until they match. To bring both to the same version, run ${serverCommand('update', serverTarget(item.target))} on the machine that keeps this server up to date.`,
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

/** A server update that did not go through, by what became of it: its title, and the rest of the sentence that names its release. */
const UPDATE_OUTCOMES: Readonly<Record<Signal<'server_update'>['outcome'], readonly [title: string, became: string]>> = {
  failed: ['The last server update failed', 'didn’t finish'],
  recovery_needed: ['A server update needs recovery', 'stopped part way'],
  stuck: ['A server update may be stuck', 'started, and nothing has been heard of it since'],
};

const HARNESS_REPAIR_TITLE: Readonly<Record<Signal<'harness_needs_repair'>['state'], (harness: string, machine: string) => string>> = {
  binary_missing: (harness, machine) => `Myco’s ${harness} command is missing on ${machine}`,
  unwritable: (harness, machine) => `Myco can’t update ${harness} on ${machine}`,
  trust_required: (harness, machine) => `${harness} needs approval on ${machine}`,
  repair_failed: (harness, machine) => `Myco couldn’t repair ${harness} on ${machine}`,
};

/** Why a failing task's latest run failed, with the machine it was interrupted on where that is what ended it. */
export function failingWhy(item: Signal<'outcome_failed'>): string {
  const interrupted = item.interruptionMachine === undefined ? null : interruptionWords(item.interruptionCode ?? 'run_interrupted_repeated', item.interruptionMachine);
  return interrupted ?? causeSentence(item.reason);
}

type Placed = Pick<Signal<'people_placed'>, 'people' | 'projects' | 'unresolved' | 'endedSignIns' | 'endedCodes'>;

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

/** Sessions whose transcripts were read lately and set conversation records aside. */
export const setAsideTitle = (sessions: number): string => `${count(sessions, 'session')} from the last 7 days may be missing some turns`;

export function setAsideMalformedWords(records: number): string {
  return records > 0 ? `Myco skipped ${count(records, 'malformed record')}. ` : '';
}

/** Administrators can open the session. Its transcript counts are visible only to the members who uploaded those transcripts. */
export function setAsideSessionPath(session: { projectId: string; sessionId: string }): string {
  return projectPath(session.projectId, `/sessions/${encodeURIComponent(session.sessionId)}`);
}

/** A stopped recording's latest known cause, with no transcript content. */
export function transcriptStopWords(item: Signal<'transcripts_stopped'>): string {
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

/** The remaining retry delay in words, rounded as every other wait on the dashboard is. */
function retryIn(at: number, now: number): string {
  return count(...untilUnits(at - now));
}
