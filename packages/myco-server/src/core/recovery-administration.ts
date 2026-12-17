import { issueRecoveryForget } from '../db/recovery/forget-commands.js';
import { databaseReadStatus } from '../read/meta.js';
import { classify, emit, readFailureTelemetry } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import { admitRecoveryExport } from './recovery-admission.js';
import { openOperatorHold } from './recovery-hold.js';
import { within } from './recovery-inventory.js';
import type { RecoveryProducerStatus } from './recovery-producer.js';
import { recoveryScheduleOf, type RecoverySchedule } from './recovery-schedule.js';
import type { ServerAdministrator } from './server-administration.js';

/**
 * What automatic recovery is doing, or that it could not be read.
 *
 * The schedule is read from this Deployment's own settings, and a running export pauses that database. The
 * producer's answer is already in hand by then, so an unreadable schedule says so and never decides the response.
 */
export type RecoveryScheduleReport = RecoverySchedule | ({ unreadable: string; database: Awaited<ReturnType<typeof databaseReadStatus>> }
  & ReturnType<typeof readFailureTelemetry>);

/** How long the schedule read may take before the answer says it is unreadable. */
const SCHEDULE_MS = 5_000;

const scheduleOf = async (env: ServerEnv, now: number, status?: RecoveryProducerStatus): Promise<RecoveryScheduleReport> => {
  try {
    return await within(() => recoveryScheduleOf(env, now, status), SCHEDULE_MS, Date.now);
  } catch (error) {
    const failure = readFailureTelemetry(error, env.platform?.classifyError);
    emit({ kind: 'recovery_schedule_unreadable', read: 'automatic_backup_settings', ...failure });
    const database = await databaseReadStatus(env.db, env.platform?.classifyError);
    const paused = status?.stage === 'export' && status.export?.running === true && !database.readable;
    return { unreadable: `Automatic backup settings could not be read.${paused ? ' The database is not answering while a backup export is running.' : ''}`,
      database, ...failure };
  }
};

/**
 * An operator backup's hold as an owner reads it: its acquisition instant, and what it means while it is open. It is the one
 * part of this answer that comes from the Deployment's database rather than the producer, so it is bounded and never
 * decides the answer: a database that cannot be read while an export has it paused says so, and never says that no
 * backup holds this Deployment.
 */
export type OperatorHoldReport =
  | { open: true; acquiredAt: number; defers: string }
  | { open: false }
  | { open: 'unknown'; reason: string };

/** How long the hold read may take before the answer says it is unknown; the producer's answer is already in hand. */
const OPERATOR_HOLD_MS = 5_000;

const operatorHoldOf = async (env: ServerEnv): Promise<OperatorHoldReport> => {
  try {
    const held = await within(() => openOperatorHold(env), OPERATOR_HOLD_MS, Date.now);
    return held === null
      ? { open: false }
      : { open: true, acquiredAt: held.acquiredAt, defers: 'a backup started by hand keeps every stored file: deletions are recorded and deferred, and storage grows by what they would have freed, until that backup completes or is given up' };
  } catch (error) {
    emit({ kind: 'recovery_operator_hold_unreadable', error_class: classify(error) });
    return { open: 'unknown', reason: 'Whether a backup started by hand is running could not be read.' };
  }
};

const standing = async ({ env, now }: ServerAdministrator, status: RecoveryProducerStatus) =>
  ({ status, operatorHold: await operatorHoldOf(env), schedule: await scheduleOf(env, now, status) });

/** What an administrator asks of this Deployment's recovery producer. */
export const recoveryAdministration = {
  /** Admits one attempt through the owner the schedule uses too, and answers how it then stands or why it was not admitted. */
  async startRecovery(administrator: ServerAdministrator) {
    const { env, memberId, now } = administrator;
    const admitted = await admitRecoveryExport(env, now, { kind: 'member', id: memberId });
    if (admitted.outcome !== 'admitted' && admitted.outcome !== 'running') return admitted;
    // The wake the Deployment already has: an admitted attempt is continued at the next wake, and a sleeping
    // Deployment waits for its cron floor without one. The producer never calls the clock itself.
    if (admitted.outcome === 'admitted') await env.wake?.().catch(() => undefined);
    return standing(administrator, admitted.status);
  },

  /** The attempt's progress, and what automatic recovery is doing. Only the schedule where there is no producer. */
  async recovery(administrator: ServerAdministrator) {
    const { env, now } = administrator;
    return env.recovery === undefined ? { schedule: await scheduleOf(env, now) } : standing(administrator, await env.recovery.status());
  },

  /** Forgets an unsettled export on an administrator's word. The command is stored only while they may still act, and the producer applies each stored command once. */
  async forgetUnsettledExport({ env, memberId, now }: ServerAdministrator) {
    if (env.recovery === undefined) return { refused: 'unavailable' as const };
    if (env.recovery.forgetUnsettledExport === undefined) return { refused: 'unrecorded' as const };
    const target = (await env.recovery.status()).unsettledExport ?? null;
    const outcome = await env.recovery.forgetUnsettledExport(await issueRecoveryForget(env.db, memberId, now, target));
    if (!('refused' in outcome)) emit({ kind: 'recovery_export_forgotten_by_owner', actor: memberId, attempt: outcome.forgotten?.attempt ?? null });
    return outcome;
  },
};
