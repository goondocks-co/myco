/**
 * The hosted recovery producer's owner surface: start one export attempt, and read what it staged.
 *
 * The schema is captured before any export runs, while the Deployment's database still answers: it stops
 * answering queries for as long as its export runs. Nothing a caller sends chooses the account, the database or the credential: those come from
 * the Deployment's own bindings. What this answers is a staging's progress, never a
 * recoverable artifact: a complete staging holds the export and every object its rows name, and becomes recoverable
 * only when an operator materializes it into a verified artifact.
 */
import { administerBackups } from '../auth/operation-handler.js';
import { forbiddenToMember } from '../auth/roles.js';
import type { AdmissionOutcome } from '../core/recovery-admission.js';
import type { OperatorHoldReport, RecoveryScheduleReport } from '../core/recovery-administration.js';
import type { RecoveryProducerStatus } from '../core/recovery-producer.js';
import { badRequest, ok } from './scope.js';

const UNAVAILABLE = 'this server cannot make automatic backups';
const unavailable = (): Response => badRequest(UNAVAILABLE);

/**
 * What an owner is told: the attempt's progress, plainly that no staging, complete or not, is recoverable yet, and any
 * operator backup holding this Deployment's objects. That hold defers deletion while it is open, so storage grows by
 * what deletion would have freed until the operator's artifact completes or it gives the attempt up.
 */
const standing = ({ status, operatorHold, schedule }: { status: RecoveryProducerStatus; operatorHold: OperatorHoldReport; schedule: RecoveryScheduleReport }): Response => ok({
  supported: true,
  ...status,
  recoverable: false,
  usable: status.form === 'artifact'
    ? 'a complete attempt is the verified artifact a restore consumes; restoring it also needs the wrapping key for its stored secrets, which is kept outside it'
    : 'a staging becomes recoverable only when an operator materializes it into a verified artifact; a complete staging is not yet one',
  operatorHold,
  schedule,
});

/** `GET /api/recovery/exports` on a Deployment that runs no producer: that it runs none, beside the schedule. */
export interface RecoveryUnsupportedAnswer {
  supported: false;
  reason: string;
  schedule: RecoveryScheduleReport;
}

/**
 * What each admission that was not made is, as an owner's request: the same statuses and envelopes this route has always
 * answered. The sequence itself belongs to `admitRecoveryExport`, which the schedule uses too.
 */
function notAdmitted(outcome: Exclude<AdmissionOutcome, { status: RecoveryProducerStatus }>): Response {
  switch (outcome.outcome) {
    case 'unavailable': return unavailable();
    case 'refused': return badRequest(outcome.message);
    case 'configuration-unavailable':
      return Response.json({ error: 'recovery_configuration_unavailable', message: outcome.message }, { status: 503 });
    case 'hold-unverified':
      return Response.json({ error: 'recovery_hold_unverified', message: 'a recovery hold is open and its attempt could not be read; try again shortly' }, { status: 503 });
    case 'unanswered':
      return Response.json({ error: 'recovery_admission_unanswered', message: 'the export admission failed or did not answer in time; its hold is settled by a later wake, and a status read shows whether it was admitted' }, { status: 503 });
    case 'deferred':
      return Response.json({ error: 'recovery_deferred_to_operator', message: `a backup started by hand has been running since ${new Date(outcome.since).toISOString()}; its own export starts once that backup ends` }, { status: 409 });
    case 'hold-retired':
      return Response.json({ error: 'recovery_hold_retired', message: 'the recovery hold for this admission was already settled; start the export again' }, { status: 409 });
  }
}

/** Admit one attempt. One already running, or one just admitted, is answered with its own status. */
export const handleStartRecoveryExport = administerBackups('startRecovery', () => undefined, started => 'outcome' in started ? notAdmitted(started) : standing(started));

/**
 * `POST /api/recovery/exports/forget-unsettled`: an owner's word that the export an earlier attempt requested and
 * never saw settle runs no longer. Every later attempt waits on that export, and fails `export_unsettled` once its
 * wait bound passes, for as long as it stays recorded; forgetting it lets the next attempt start its own. Refused
 * while an attempt still runs, as that attempt may be following it, and until the provider has said nothing of that
 * export for the stale window, when it may still run.
 */
export const handleForgetUnsettledExport = administerBackups('forgetUnsettledExport', () => undefined, outcome => {
  if (!('refused' in outcome)) return ok({ forgotten: outcome.forgotten });
  switch (outcome.refused) {
    case 'unavailable': return unavailable();
    case 'unrecorded': return badRequest('this server records no unfinished backup export');
    case 'not_admin': return forbiddenToMember();
    case 'attempt_advancing':
      return Response.json({ error: 'recovery_attempt_running', message: `attempt ${outcome.attempt} is still running and may be following that export, so nothing was forgotten; try again once it ends` }, { status: 409 });
    case 'export_recent':
      return Response.json({
        error: 'recovery_export_recent', forgettableAt: outcome.forgettableAt,
        message: `the export attempt ${outcome.attempt} requested was reported running too recently to be taken as ended, so nothing was forgotten; it can be forgotten from ${new Date(outcome.forgettableAt).toISOString()}`,
      }, { status: 409 });
  }
});

/**
 * The attempt's progress, and what automatic recovery is doing. Nothing is re-read from the Deployment here:
 * whether the exported bytes match the schema the attempt captured is decided in the producer's own work, against
 * those bytes, and a later legitimate migration must never invalidate a snapshot that is whole as taken.
 * A Deployment with no producer is a fact the status reports, not a request refused: the schedule says the same.
 */
export const handleRecoveryExportStatus = administerBackups('recovery', () => undefined, held =>
  'status' in held ? standing(held) : ok({ supported: false, reason: UNAVAILABLE, schedule: held.schedule } satisfies RecoveryUnsupportedAnswer));
