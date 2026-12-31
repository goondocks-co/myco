/** What a person may decide of a signal, in words: what Myco does on a yes, what comes of a no, and what earlier decisions came to. */
import type { DecisionEntry, Signal, SignalKind } from '@goondocks/myco-shared/signals';
import { taskWords } from '@goondocks/myco-shared/task-words';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { harnessLabel } from '../../lib/harness';
import { memberLabel } from '../../lib/member-name';
import { CHECK_TITLES } from '../admin/health/words';
import { capitalized } from '../today/words';

type ProjectName = (projectId: string) => string | null;

/** A repair a person can say yes to: its button, what it will do before they do, and what is said while it runs. */
export interface ApproveWords { label: string; will: string; doing: string }

const named = (id: string, label: string | null): string => memberLabel({ id, label }) ?? 'them';
const APPROVE: { [K in SignalKind]?: (item: Signal<K>) => ApproveWords } = {
  outcome_failed: () => ({ label: 'Try again', will: 'Trying again starts it once more, and counts toward the work budget.', doing: 'Trying it again' }),
  repository_preparation_failed: () => ({ label: 'Try again', will: 'Trying again prepares the repository and does the work that needs it. It counts toward the work budget.', doing: 'Trying it again' }),
  store_check: () => ({ label: 'Check again', will: 'Checking again runs it from the start.', doing: 'Checking the database again' }),
  server_update: ({ release }) => ({ label: 'Update again', will: `Updating again has the machine that keeps this server up to date install ${release}. The server may not answer for a moment.`, doing: 'Asked for the update again' }),
  person_held: ({ memberId, memberLabel, projectName }) => ({ label: `Add ${named(memberId, memberLabel)} to ${projectName}`, will: 'Once added, they see everything in the project.', doing: 'Adding them' }),
};
/** What Myco does on a yes, or null where this signal has no repair to offer. */
export const approveWords = <K extends SignalKind>(item: Signal<K>): ApproveWords | null => (APPROVE[item.kind] as ((item: Signal<K>) => ApproveWords) | undefined)?.(item) ?? null;

/** One way to say no, with what comes of it. */
export interface NoWords { choice: 'leave' | 'turn_off'; label: string; means: string }

export const noWords = ({ choices = [], turnsOff }: Signal): NoWords[] => [
  ...(choices.includes('leave') ? [{ choice: 'leave' as const, label: 'Leave it as it is', means: 'Myco asks again only if it gets worse or happens again.' }] : []),
  ...(choices.includes('turn_off') && turnsOff !== undefined
    ? [{ choice: 'turn_off' as const, label: `Turn off ${capabilityName(turnsOff)} here`, means: 'Myco stops that work in this project until someone turns it on again.' }] : []),
];
/** The work each switch of a project turns off, as it is said after "Turn off". */
const CAPABILITY_NAMES: Readonly<Record<string, string>> = { cortex: 'context for sessions', canopy: 'the code map', vault_evolution: 'learning', spore_curation: 'the curation of spores and plans' };
const capabilityName = (capability: string): string => CAPABILITY_NAMES[capability] ?? 'this work';

/** What an earlier decision has to do with the signal being asked about again, or null where it says nothing new. */
export function askedAgainWords({ decision }: Signal, now: number): string | null {
  if (decision === undefined) return null;
  if (decision.choice === 'leave') return `It was left as it is ${agoWords(decision.at, now)}, and has got worse or happened again since.`;
  if (decision.outcome === 'failed') return `It was tried again ${agoWords(decision.at, now)}, and failed again.`;
  return null;
}

/** The facts a decision kept, as they are read back: whatever is missing is an empty text. */
interface Kept { text: (name: string) => string; project: string }
const ABOUT: { [K in SignalKind]?: (kept: Kept) => string } = {
  outcome_failed: ({ text, project }) => `${capitalized(taskWords(text('task')).doing)} in ${project}`,
  repository_preparation_failed: ({ project }) => `Preparing the repository of ${project}`,
  repository_missing: ({ project }) => `A repository for ${project}`,
  store_check: ({ text }) => CHECK_TITLES[text('check') as Signal<'store_check'>['check']] ?? 'A database check',
  server_update: ({ text }) => `The server update to ${text('release')}`,
  login_ending: ({ text }) => `The end of the login ${text('login')}`,
  access_key_expiring: ({ project }) => `An access key of ${project}`,
  agent_took_over: ({ text }) => `${harnessLabel(text('to'))} doing the work of ${harnessLabel(text('from'))}`,
  harness_needs_repair: ({ text }) => `Repairing ${harnessLabel(text('harness'))} on ${text('machineName') || 'a machine'}`,
  harness_capture_silent: ({ text }) => `${harnessLabel(text('harness'))} no longer appearing on ${text('machineName') || 'a machine'}`,
  people_in_no_project: () => 'People in no project',
  person_held: ({ project }) => `A teammate’s held work in ${project}`,
  budget_holds_work: ({ text }) => `The budget for ${taskWords(text('task')).doing}`,
};
/** What a decision was about, from the few facts it kept. */
export function decidedAbout({ kind, facts }: DecisionEntry, projectName: ProjectName): string {
  const text = (name: string) => typeof facts[name] === 'string' ? facts[name] : '';
  return ABOUT[kind]?.({ text, project: projectName(text('projectId')) ?? 'a project' }) ?? 'Something this page has no words for';
}

/** What came of a decision. `askedAgain` says that its signal is open again because it got worse. */
export function cameOf(entry: DecisionEntry, askedAgain: boolean): string {
  if (entry.undone) return 'Undone';
  if (entry.choice === 'turn_off') return 'Turned off';
  if (entry.choice === 'leave' && !entry.latest) return 'Left as it was';
  if (entry.choice === 'leave') return askedAgain ? 'Left as it was. It got worse or happened again, so Myco asked again' : 'Left as it is. Asked again only if it gets worse or happens again';
  return { running: 'Approved, and under way', worked: 'Approved. It worked', failed: 'Approved. It failed', unknown: 'Approved' }[entry.outcome ?? 'unknown'];
}
