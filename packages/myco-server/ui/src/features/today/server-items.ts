/**
 * Things that need an admin which the dashboard reads beside `/api/attention`: a store check that found a problem, an
 * automatic backup attempt that failed, and a server update that did not go through.
 * Each is said as one "Needs you" item with a way to finish it and, where the product has one, a way to decline it.
 */
import { olderThanServing, serverCommand, serverTarget } from '@goondocks/myco-shared/server-update-words';
import { dateTimeWords, dayWords } from '@goondocks/myco-shared/time-words';
import { possiblyStuck } from '../admin/health/update-words';
import type { CheckStatus, MaintenanceAnswer, MaintenanceOutcome, RecoveryStatus, ServerUpdateState } from '../admin/health/wire';
import { attemptWords, CHECK_TITLES, findingWords, latestWords, outcomeWords } from '../admin/health/words';
import { BACKUP_SCHEDULE_ADDRESS, BACKUPS_ADDRESS, CHECK_SCHEDULE_ADDRESS, SERVER_UPDATES_ADDRESS, UPKEEP_ADDRESS } from '../../routes/nav';
import type { AttentionItem } from './wire';
import type { NeedsYouWords } from './words';

type Producer = Extract<RecoveryStatus, { supported: true }>;
type Overdue = Extract<AttentionItem, { kind: 'backup_overdue' }>;

export type ServerItem =
  /** `latest` is the check's last finished outcome; `rerunning` says a new run of it is under way. */
  | { kind: 'store_check'; tone: 'warn' | 'bad'; check: CheckStatus['check']; latest: MaintenanceOutcome; rerunning: boolean }
  /** `overdue` is the attention answer's overdue backup, said with the failure as one item. */
  | { kind: 'backup_failed'; tone: 'bad'; recovery: Producer; overdue?: Overdue }
  | { kind: 'server_update'; tone: 'bad' | 'warn'; release: string; standing: 'failed' | 'recovery' | 'stuck'; command: string };

/** The reads the server-side items come from, by what each checks, as "Needs you" names them. */
export const SERVER_READS = { storeChecks: 'store checks', backups: 'automatic backups', updates: 'server updates' } as const;
export type ServerReadName = (typeof SERVER_READS)[keyof typeof SERVER_READS];

/** What the server-side items read: what they found, which reads are still on their way, and which failed. */
export interface ServerItemsRead {
  items: ServerItem[];
  /** Reads with no answer yet, by what they check. */
  checking: ServerReadName[];
  /** Reads that failed, by what they check; an item they found before stays listed. */
  unchecked: ServerReadName[];
}

const finished = (outcome: MaintenanceOutcome | null | undefined): outcome is MaintenanceOutcome =>
  outcome != null && (outcome.state === 'findings' || outcome.state === 'failed');

/**
 * Each store check whose last finished run found a problem or did not finish. While a new run of it is under way, the
 * finding `before` held for it stays, since the new run has not settled it.
 */
export function storeCheckItems(answer: MaintenanceAnswer | undefined, before: ReadonlyMap<string, MaintenanceOutcome> = new Map()): ServerItem[] {
  return (answer?.checks ?? []).flatMap((check): ServerItem[] => {
    const latest = check.running ? before.get(check.check) : check.latest;
    if (!finished(latest)) return [];
    return [{ kind: 'store_check', tone: latest.state === 'findings' ? 'bad' : 'warn', check: check.check, latest, rerunning: check.running }];
  });
}

/**
 * The automatic backup's last attempt, when it ended failed: its terminal stage, never a refusal it is still retrying.
 * With the schedule readable, automatic backups must be on; with it unreadable, the attempt the producer reports counts.
 */
export function backupFailedItems(answer: RecoveryStatus | undefined): ServerItem[] {
  if (answer?.supported !== true) return [];
  const schedule = 'unreadable' in answer.schedule ? null : answer.schedule;
  const failed = schedule === null ? answer.stage === 'failed' : schedule.configured && schedule.latest?.stage === 'failed';
  return failed ? [{ kind: 'backup_failed', tone: 'bad', recovery: answer }] : [];
}

/**
 * The last server update, when it failed, waits for recovery or was accepted so long ago that it may be stuck. The
 * server names only its newest request, so a later one replaces it, an update run by command included; a failure is also past once the server runs a newer release than it named.
 * Running the very release that failed proves nothing: an update of the same release can fail too.
 */
export function serverUpdateItems(state: ServerUpdateState | undefined, now: number): ServerItem[] {
  const last = state?.lastRequest;
  if (!state || !last) return [];
  const standing = last.result === 'recovery_needed' ? 'recovery' : possiblyStuck(last, now) ? 'stuck'
    : last.result === 'failed' && olderThanServing(last.release, state.release) !== true ? 'failed' : null;
  return standing === null ? [] : [{ kind: 'server_update', tone: standing === 'stuck' ? 'warn' : 'bad', release: last.release, standing, command: serverCommand('update', serverTarget(state.target)) }];
}

/** Whether the automatic backup's schedule could not be read, so whether it is overdue or failing is not known. */
export const backupUnchecked = (answer: RecoveryStatus | undefined): boolean => answer?.supported === true && 'unreadable' in answer.schedule;

/**
 * The items "Needs you" lists and counts: each attention item a person must act on and each server-side item, an
 * overdue backup said once with a failed attempt.
 */
export function needsItems(attention: readonly AttentionItem[], server: readonly ServerItem[]): { attention: AttentionItem[]; server: ServerItem[] } {
  const overdue = attention.find((item): item is Overdue => item.kind === 'backup_overdue');
  if (overdue === undefined || !server.some((item) => item.kind === 'backup_failed')) return { attention: [...attention], server: [...server] };
  return {
    attention: attention.filter((item) => item !== overdue),
    server: server.map((item) => (item.kind === 'backup_failed' ? { ...item, overdue } : item)),
  };
}

/** A server update that needs someone, by how it stands: its title, and what became of it. */
const UPDATE_STANDINGS = {
  failed: ['The last server update failed', 'didn’t finish'],
  recovery: ['A server update needs recovery', 'stopped part way'],
  stuck: ['A server update may be stuck', 'started, and nothing has been heard of it since'],
} as const;

export function serverItemWords(item: ServerItem): NeedsYouWords {
  switch (item.kind) {
    case 'store_check': {
      const title = CHECK_TITLES[item.check];
      const rerun = item.rerunning ? ' A new check is running now.' : '';
      return {
        title: item.latest.state === 'findings' ? `${title} found a problem` : `${title} didn’t finish`,
        detail: item.latest.state === 'findings'
          ? `${findingWords(item.latest.findingCodes?.[0])} Found ${dateTimeWords(item.latest.finishedAt ?? item.latest.startedAt)}; what it found is listed under Upkeep.${rerun}`
          : `${outcomeWords(item.latest, false)}${rerun}`,
        action: { label: 'See what it found, and run it again', to: UPKEEP_ADDRESS },
        decline: { label: 'Change when it runs', to: CHECK_SCHEDULE_ADDRESS },
      };
    }
    case 'backup_failed': {
      const schedule = 'unreadable' in item.recovery.schedule ? null : item.recovery.schedule;
      const attempt = schedule === null ? attemptWords(item.recovery.attempt, item.recovery.stage, item.recovery.form) : latestWords(schedule, item.recovery.form);
      const overdue = item.overdue === undefined ? '' : item.overdue.lastBackupAt === null ? ' No backup has completed yet.' : ` None has completed since ${dayWords(item.overdue.lastBackupAt)}.`;
      return {
        title: 'The last automatic backup failed',
        detail: `${attempt}${overdue}`,
        action: { label: 'See why, in Backups', to: BACKUPS_ADDRESS },
        decline: { label: 'Change how often it runs', to: BACKUP_SCHEDULE_ADDRESS },
      };
    }
    case 'server_update':
      return {
        title: UPDATE_STANDINGS[item.standing][0],
        detail: `The update to ${item.release} ${UPDATE_STANDINGS[item.standing][1]}. Run ${item.command} on the machine that keeps this server up to date.`,
        action: { label: 'See the update, on Health', to: SERVER_UPDATES_ADDRESS },
      };
  }
}

/** A stable key for a server-side item, so a list keeps each in place across reads. */
export const serverItemKey = (item: ServerItem): string =>
  item.kind === 'store_check' ? `store_check:${item.check}` : item.kind;
