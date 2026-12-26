import { diagnosticReaderCode, STORED_KEY_READER_CODES } from '@goondocks/myco-shared/run-diagnostic';
import { parseRunError, runErrorDiagnostic, runErrorReasonWords } from '@goondocks/myco-shared/run-text';
import { type RunControlRefusalCode } from '@goondocks/myco-shared/run-control';
export const STALE_RUN_ERROR = 'the machine running it stopped responding';
export const STALE_PENDING_REASON = 'no machine started the task within a day';
export const LAUNCH_REFUSED_ERROR = 'the machine could not start the task';

/** How a run that closed without the report its task owes is recorded (`core/run-postconditions.ts`). */
export const RUN_CLOSE_ERROR = 'the run ended without its report';
/** How a run that reported but left no row is recorded. */
export const RUN_CLOSE_ARTIFACT_ERROR = 'the run ended without its artifact';
/** How a run whose closing reports carry no audit is recorded. */
export const RUN_CLOSE_AUDIT_ERROR = 'the run ended without its audit';

export type RunErrorCode = RunControlRefusalCode | 'lease_lapsed' | 'machine_did_not_start' | 'machine_unresponsive' | 'task_start_failed' | 'model_not_applied' | 'ended_without_report' | 'ended_without_result' | 'report_without_audit' | 'run_cancelled'
  | 'budget_too_small' | 'budget_wait_expired' | 'cards_wait_expired'
  | 'agent_not_signed_in' | 'agent_rate_limited' | 'agent_model_refused' | 'agent_timed_out' | 'agent_crashed' | 'agent_out_of_credit' | 'agent_invalid_key'
  | (typeof STORED_KEY_READER_CODES)[keyof typeof STORED_KEY_READER_CODES]
  | 'repository_unprepared' | 'agent_failed' | 'agent_launch_failed' | 'agent_login_in_use' | 'agent_protocol_error' | 'agent_permission_refused' | 'agent_tools_unlisted' | 'agent_tools_unused' | 'run_failed';

/** The code a run whose worker reported this error is recorded under: its diagnostic's reader code, or `run_failed`. */
export const diagnosticErrorCode = (error: string | null): RunErrorCode => {
  const code = parseRunError(error ?? '')?.code;
  return code === 'repository_unprepared' ? code : code === 'login_in_use' ? 'agent_login_in_use' : diagnosticReaderCode(runErrorDiagnostic(error));
};

const CLOSE_CODES: ReadonlyArray<readonly [error: string, code: RunErrorCode]> = [
  [RUN_CLOSE_ERROR, 'ended_without_report'], [RUN_CLOSE_ARTIFACT_ERROR, 'ended_without_result'], [RUN_CLOSE_AUDIT_ERROR, 'report_without_audit'],
];
/** The code of an error that opens with a rule its run closed short of, or null for any other. */
const closeCodeOf = (error: string): RunErrorCode | null => CLOSE_CODES.find(([unmet]) => error === unmet || error.startsWith(`${unmet}: `))?.[1] ?? null;
/** The code a run that closed short of its task's rule is recorded under. */
export const closeErrorCode = (unmet: string): RunErrorCode => closeCodeOf(unmet) ?? 'run_failed';

/** Stored codes take precedence; text matching admits rows with no recorded code. */
export function runErrorCode(error: string | null, storedCode: string | null = null): string | null {
  if (storedCode === null || storedCode === 'run_failed') {
    if (parseRunError(error ?? '')?.code === 'repository_unprepared') return 'repository_unprepared';
    const closed = closeCodeOf(error ?? '');
    if (closed !== null) return closed;
  }
  if (storedCode !== null) return storedCode;
  if (error === null) return null;
  if (error === STALE_PENDING_REASON || error === 'no runtime took the run within a day' || /^no worker reporting .+ took the run within a day$/.test(error)) return 'machine_did_not_start';
  if (error === STALE_RUN_ERROR || error === 'the runtime went away') return 'machine_unresponsive';
  if (error.startsWith(LAUNCH_REFUSED_ERROR) || error.startsWith('the runtime refused to start')) return 'task_start_failed';
  return diagnosticErrorCode(error);
}

/** What a failed run's record says beyond its code, in a reader's words: the reason stored with it, else what its error adds. */
export const runErrorReason = (error: string | null, storedReason: string | null): string | null => storedReason ?? runErrorReasonWords(error);

/** Only administrators can read where a runner sourced its sign-in. */
export function visibleRunErrorCode(code: string | null, includeSignIn: boolean): string | null {
  if (includeSignIn) return code;
  if (code === STORED_KEY_READER_CODES.out_of_credit) return diagnosticReaderCode('out_of_credit');
  if (code === STORED_KEY_READER_CODES.invalid_key) return diagnosticReaderCode('invalid_key');
  return code;
}

/** Every recorded code a reader is shown as `shown`: none for a code that reader is never shown. */
export const recordedRunErrorCodes = (shown: string, includeSignIn: boolean): string[] =>
  [...new Set([shown, ...Object.values(STORED_KEY_READER_CODES)])].filter((code) => visibleRunErrorCode(code, includeSignIn) === shown);

/** A skipped run's known classifier, or a named fallback for free text. */
export function skipReasonCode(reason: string | null): string | null {
  if (reason === null) return null;
  if (reason === STALE_PENDING_REASON || reason === 'no runtime took the run within a day') return 'machine_did_not_start';
  return /^[a-z]+(?:_[a-z]+)+$/.test(reason) ? reason : 'run_not_needed';
}
