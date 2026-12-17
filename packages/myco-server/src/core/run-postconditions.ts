import { runStatus, terminalRun, type FinishedRunStatus } from '@goondocks/myco-shared/vocabulary';
import { curationAnswerPresent } from '../db/spores/curation-answer.js';
import { curationOutcomeCounts } from '../db/spores/curation-run.js';
import { runCardsFinished } from './turn-cards.js';
import { runWroteCard } from '../db/learning/cards.js';
import { assignmentOf } from '../db/run-context.js';
import type { CardAssignment } from './learning-stages.js';
import { emit } from '../telemetry.js';
/**
 * What a run must have recorded before it may close as completed.
 *
 * The runtime says a run finished; the server decides whether it did. Both front
 * doors a run ends through — a container reporting its own status over the run
 * routes, and a worker reporting an outcome for the run it leases — carry the
 * runtime's word about work the server can see for itself. A harness that ends
 * its turn without ever calling the Deployment has spent its budget and written
 * nothing, and on the runtime's word alone that run lands `completed`. The rule
 * lives here, beside the store that holds the evidence, rather than in the
 * runtime that is the thing being checked.
 *
 * Two kinds of evidence, and a task names one or both. **A report is the
 * model's claim about its own pass**: a report listing zero spores passes — the
 * counts inside it are the model's word, not something the server can hold it
 * to. **An artifact is the row the run owed**, and the server can see whether it
 * exists. A task whose product is a stored row names both, so a run whose write
 * met a refusal — an unheld surface, a lost connection — closes failed by name
 * rather than completed on the strength of a report it filed anyway.
 *
 * A task may name several reports, one of which says the run wrote nothing: an
 * extraction pass that finds no unread prompt reports a skip, and that is as
 * complete a pass as one that wrote ten spores. A run whose evidence is only
 * such a skip owes no row — but the skip is still the model's word, so a rule
 * names what the server reads to agree with it (`skipHolds`): no unread prompt
 * for extraction, a seeded Project for seeding, a standing title for titling. A
 * skip the server cannot agree with closes failed, naming the artifact.
 *
 * A dry run reaches no artifact check: it does the work and writes nothing by
 * the dispatcher's decision, and that decision is on its own row.
 *
 * **Every retained task declares a rule**, and
 * `tests/myco-server/task-catalogue.test.ts` holds this table equal to the task
 * catalogue's own. A task with no entry would close on the runtime's word while
 * reading as governed, so there is no entry that means "no rule".
 */
import { agentProse, strictName, parseRunError, LATE_HARNESS_ERROR_NOTE, parseHarnessStop, harnessStopFromError, type HarnessStop } from '@goondocks/myco-shared/run-text';
import { HARNESS_STOP_KEY, ENDED_NOTE_KEY } from '../db/run-context.js';
import type { RelationalStore } from './adapters.js';
import type { ProjectKey } from '../read/scope.js';
import { listReports, runRecordedWrite, insertReport, type ReportInsert } from '../db/runs/evidence.js';
import { sessionNamedByRun, type RunRow, getRun, type RunCaller } from '../db/runs/lifecycle.js';
import { MAP_ACTION, MAP_TASK, MAP_UNCHANGED_ACTION } from '@goondocks/myco-shared/canopy';
import { canopyMapWrittenBy } from './canopy.js';
import { sessions_sessionCarriesTitle as sessionCarriesTitle } from '../read/catalog/sessions.js';
import { sporeAuthoredBy } from '../db/spores/records.js';
import { activeSporesAtLeast } from '../db/spores/counts.js';
import { CARD_TOOL, LEARNING_TOOL, TITLE_WRITE_TOOL } from './tool-catalogue.js';
import { CURATION_TASK, EXTRACTION_TASK, PLAN_CURATION_TASK, SEEDING_TASK, TITLING_TASK } from './task-catalogue.js';
import { planCurationCompletedBy } from './plan-curation.js';
import { CARD_TASK } from '@goondocks/myco-shared/turn-card';
import { SEEDED_SPORE_FLOOR } from './seeding-params.js';
import { EMBEDDING_REPORT_ACTION, EMBEDDING_TASK } from './embedding/task.js';
import { titlingParamsOf } from './titling-params.js';
import { parseRunAudit } from './run-audit.js';
import { runHasAttempt } from '../db/runs/steps.js';
import { RUN_CLOSE_AUDIT_ERROR } from './reader-codes.js';

/** The report a run records to say it found nothing to write. */
export const RUN_SKIP_ACTION = 'skip';

/** What one task's run owes before it closes. */
interface RunCloseRule {
  /** The report actions the run must have recorded one of. */
  reports: readonly string[];
  /** The evidence this rule requires, in reader words. */
  description: readonly string[];
  /** Whether the row this run owed exists. Absent for a task whose product is the report itself. */
  artifact?: (db: RelationalStore, scope: ProjectKey, run: RunRow) => Promise<boolean>;
  /** Whether the server's own read agrees with a skip. Absent where a skip is not accepted. */
  skipHolds?: (db: RelationalStore, scope: ProjectKey, run: RunRow) => Promise<boolean>;
  /**
   * Set where an agent does the task: a report closes the run only with its audit (`core/run-audit.ts`). A run owes it
   * only where a worker's claim recorded its attempt (`owesAudit`), so a run claimed before attempts were recorded, or
   * run by a container, closes as it did.
   */
  audited?: true;
}

/** The report a titling run files, whatever it found to do. */
export const TITLING_REPORT_ACTION = 'summary';
/** The report an extraction run files after reading a page of prompts. */
export const EXTRACTION_REPORT_ACTION = 'extract';
/** The report action a card run closes with. */
export const CARD_REPORT_ACTION = 'carded';
/** The report a seeding run files after writing a Project's first spores. */
export const SEEDING_REPORT_ACTION = 'seed';

/**
 * Whether THIS run wrote the title on the session its dispatch named.
 *
 * The session is read off the run's own recorded context, which the dispatcher
 * wrote and no runtime may move, so the row checked is the one the dispatch named
 * to write. A run whose context names no session owed a title it can never be
 * held to, and answers false rather than passing on the absence.
 *
 * **A title standing on the session is not this run's work.** An owner may
 * re-title any session, titled or not, and that write goes over whatever is
 * there; a session may also carry a title with no claim stamp at all. So a run
 * that filed its report and never called would pass on a title an earlier run
 * wrote. The run key is the write the run landed (`RUN_WRITE_EVENT`), the same
 * question the canopy map asks of its own artifact row — that one carries a run
 * column and the session row does not. The title is checked as well, so a write
 * recorded against a row that no longer holds one does not pass.
 *
 * The record is a second statement after the title commits, and it throws where
 * the store refuses it, so a store fault between the two leaves the title
 * standing and the run failed for an artifact it did in fact write. A
 * `titled_by_run` column on the session would make the two one write and is the
 * long-run shape; the record is what holds the rule without a migration.
 */
async function titleWrittenBy(db: RelationalStore, scope: ProjectKey, run: RunRow): Promise<boolean> {
  const sessionId = sessionNamedByRun(run);
  if (sessionId === null) return false;
  return (await runRecordedWrite(db, scope, run.id, TITLE_WRITE_TOOL)) && (await sessionCarriesTitle(db, scope, sessionId));
}

/** Whether THIS run completed its learning slice. */
export async function learningCompletedBy(db: RelationalStore, scope: ProjectKey, run: RunRow): Promise<boolean> {
  return runRecordedWrite(db, scope, run.id, LEARNING_TOOL);
}

/**
 * Whether THIS run completed its card assignment. Each stored card names its run, so cards prove the write where the
 * Project stopped the run's work before the record landed. One of the two is owed: a run whose turns all changed still
 * has to call for its write.
 */
export async function cardsWrittenBy(db: RelationalStore, scope: ProjectKey, run: RunRow): Promise<boolean> {
  const held = assignmentOf<CardAssignment>(run.runContext, 'cards');
  return held !== null
    && (await runRecordedWrite(db, scope, run.id, CARD_TOOL) || await runWroteCard(db, scope.projectId, held.sessionId, run.id))
    && await runCardsFinished(db, scope.projectId, held.sessionId, run.id, held.assignment.turns);
}

/** Whether THIS run wrote a spore: the spore row's `author` column names the run. */
async function sporesWrittenBy(db: RelationalStore, scope: ProjectKey, run: RunRow): Promise<boolean> {
  return sporeAuthoredBy(db, scope, run.id);
}

/** A seeding skip holds when the Project already holds enough active spores to count as seeded. */
async function alreadySeeded(db: RelationalStore, scope: ProjectKey): Promise<boolean> {
  return activeSporesAtLeast(db, scope.projectId, SEEDED_SPORE_FLOOR);
}

/** A titling skip holds when the session its dispatch named carries a title; a refresh exists to replace that title, so none holds for it. */
async function titleStands(db: RelationalStore, scope: ProjectKey, run: RunRow): Promise<boolean> {
  const sessionId = sessionNamedByRun(run);
  if (titlingParamsOf(run.runContext)?.mode === 'refresh') return false;
  return sessionId !== null && (await sessionCarriesTitle(db, scope, sessionId));
}

/** What each task's run must have left behind, by task. Every retained task appears. */
export const RUN_CLOSE_RULES: Readonly<Record<string, RunCloseRule>> = {
  'curate-spores': { description: ['One checked revision-bound answer, applied atomically or stored as a dry-run preview.'], reports: [], artifact: curationAnswerPresent },
  [PLAN_CURATION_TASK]: { description: ['A revision-bound decision with its note for every assigned plan, each status change citing its evidence, and a curation report with its audit.'], reports: ['curated'], artifact: planCurationCompletedBy, audited: true },
  [MAP_TASK]: { description: ['A report with its audit and a code map written by this run, or a report with its audit that the map is unchanged.'], reports: [MAP_ACTION, MAP_UNCHANGED_ACTION], artifact: canopyMapWrittenBy, audited: true },
  [EMBEDDING_TASK]: { description: ['A report of the search index update.'], reports: [EMBEDDING_REPORT_ACTION] },
  // The whole product of a titling run is the title on the session its dispatch
  // named, which is why it names an artifact and not the report alone.
  // A write refused for a title already standing is a pass with nothing to do, and closes as one.
  [TITLING_TASK]: { description: ['A report with its audit and a title written by this run for its session, or a supported skip when a title already stands.'], reports: [TITLING_REPORT_ACTION, RUN_SKIP_ACTION], artifact: titleWrittenBy, skipHolds: titleStands, audited: true },
  [EXTRACTION_TASK]: { description: ['A report with its audit and the learning slice completed by this run.'], reports: [EXTRACTION_REPORT_ACTION], artifact: learningCompletedBy, audited: true },
  [CARD_TASK]: { description: ['A report and turn cards for every assigned turn whose material is unchanged.'], reports: [CARD_REPORT_ACTION], artifact: cardsWrittenBy },
  // Seeding owes spores authored by the run, or a skip supported by the Project's active spores.
  [SEEDING_TASK]: { description: ['A report with its audit and a spore written by this run, or a supported skip when the project already has enough active spores.'], reports: [SEEDING_REPORT_ACTION, RUN_SKIP_ACTION], artifact: sporesWrittenBy, skipHolds: (db, scope) => alreadySeeded(db, scope), audited: true },
};

/** The rule this task's runs close under, or undefined for a name this Deployment does not serve. */
function closeRuleFor(task: string | null): RunCloseRule | undefined {
  return task === null ? undefined : RUN_CLOSE_RULES[task];
}

/** How a run that closed without the report its task owes is recorded. */
export const RUN_CLOSE_ERROR = 'the run ended without its report';
/** How a run that reported but left no row is recorded. */
export const RUN_CLOSE_ARTIFACT_ERROR = 'the run ended without its artifact';

/**
 * The report actions a task's run may close with, or null for a task held to
 * no rule. The one vocabulary the report tool accepts and the judgment reads:
 * a rule that means to hear a pass with nothing to do lists the skip itself.
 */
export function acceptedActions(task: string | null): readonly string[] | null {
  return closeRuleFor(task)?.reports ?? null;
}

export interface RunCloseEvidence {
  hasReport: boolean;
  /** Whether a closing report carries its audit; null for a task whose reports owe none. */
  hasAudit: boolean | null;
  artifactPresent: boolean | null;
  skipSupported: boolean | null;
  targetSessionId: string | null;
}

/** Whether this run's closing report owes its audit: its task's rule is audited and a worker's claim recorded its attempt. */
async function owesAudit(db: RelationalStore, scope: ProjectKey, run: RunRow): Promise<boolean> {
  return closeRuleFor(run.task)?.audited === true && await runHasAttempt(db, scope, run.id);
}

/** Current persisted evidence under the task's close rule; null for an ungoverned task. */
export async function readRunCloseEvidence(db: RelationalStore, scope: ProjectKey, run: RunRow): Promise<RunCloseEvidence | null> {
  const rule = closeRuleFor(run.task);
  if (rule === undefined) return null;
  const evidence = (await listReports(db, scope, run.id)).reports.filter((report) => rule.reports.includes(report.action));
  const result: RunCloseEvidence = {
    hasReport: rule.reports.length === 0 || evidence.length > 0, hasAudit: await owesAudit(db, scope, run) ? evidence.some((report) => report.audit !== null || report.auditMoved) : null,
    artifactPresent: null, skipSupported: null, targetSessionId: sessionNamedByRun(run),
  };
  if (!result.hasReport || rule.artifact === undefined || run.dryRun === 1 && run.task !== CURATION_TASK) return result;
  if (evidence.length > 0 && evidence.every((report) => report.action === RUN_SKIP_ACTION)) {
    result.skipSupported = rule.skipHolds === undefined || await rule.skipHolds(db, scope, run);
  } else {
    result.artifactPresent = await rule.artifact(db, scope, run);
  }
  return result;
}

/**
 * Why this run may not close as completed, or null when it may: no closing report, then no artifact or an unsupported
 * skip, then no audit on any closing report. Whatever the run wrote stays written; only the outcome is decided here.
 */
export async function runCloseRefusal(db: RelationalStore, scope: ProjectKey, run: RunRow): Promise<string | null> {
  const evidence = await readRunCloseEvidence(db, scope, run);
  if (evidence === null) return null;
  if (!evidence.hasReport) return RUN_CLOSE_ERROR;
  if (evidence.artifactPresent === false || evidence.skipSupported === false) return RUN_CLOSE_ARTIFACT_ERROR;
  return evidence.hasAudit === false ? RUN_CLOSE_AUDIT_ERROR : null;
}

/** How a report under an action a task's rule cannot hear is refused, on either door a run reports through. */
export function unacceptedActionError(task: string | null, accepted: readonly string[]): string {
  return `a ${task ?? 'run'} run closes with action ${accepted.map((a) => `"${a}"`).join(' or ')}`;
}

/**
 * What recording a report answered: the row landed, the run is not one this Project holds, or the action is one its
 * task cannot close under. A landed row whose audit is absent or malformed says why in `auditError`, where the run's
 * task owes one or an audit is offered: the report stands without it, and cannot close the run as completed.
 */
type ReportOutcome =
  | { recorded: true; auditError: string | null; auditRepairs: string[] }
  | { recorded: false; reason: 'unheld' }
  | { recorded: false; reason: 'unaccepted'; error: string };

/** A report as either door offers it: the audit is the caller's raw argument, judged here. */
type ReportOffer = Omit<ReportInsert, 'audit'> & { audit: unknown };

/** The most characters a report's summary and its details are stored with, on either door a run reports through. */
export const REPORT_TEXT_FIELDS = ['summary', 'details', 'audit'] as const;
export const MAX_REPORT_SUMMARY_CHARS = 4_096;
export const MAX_REPORT_DETAILS_CHARS = 65_536;

/**
 * Record a run's report: the one door every report lands through, on the MCP
 * surface and the container's route alike.
 * An action the run's task cannot close under is refused here, naming what it
 * can, and leaves no row; a row the judgment would ignore is never written. The
 * audit is held to its shape here (`parseRunAudit`), and the summary and details
 * are stored as agent prose (`agentProse`), so both doors store the same thing
 * for the same offer.
 */
export async function recordReport(db: RelationalStore, scope: ProjectKey, report: ReportOffer, caller?: RunCaller): Promise<ReportOutcome> {
  const run = await getRun(db, scope, report.runId);
  if (run === null) return { recorded: false, reason: 'unheld' };
  // A report names its agent by an identifier, and its action from the task's own list; a task held to no rule takes none.
  if (strictName(report.agentId) === null) return { recorded: false, reason: 'unaccepted', error: 'a report names its agent by an identifier' };
  const accepted = acceptedActions(run.task);
  if (accepted === null) return { recorded: false, reason: 'unaccepted', error: `a ${run.task ?? 'run'} run closes under no rule, so it takes no report` };
  if (!accepted.includes(report.action)) return { recorded: false, reason: 'unaccepted', error: unacceptedActionError(run.task, accepted) };
  const offered = report.audit === undefined || report.audit === null ? null : parseRunAudit(report.audit);
  const audit = offered?.ok === true ? JSON.stringify(offered.audit) : null;
  const auditError = offered === null
    ? (await owesAudit(db, scope, run) ? 'the report carries no audit' : null)
    : (offered.ok ? null : offered.error);
  const auditRepairs = offered?.ok === true ? offered.repairs : [];
  // The agent's own words, bounded and masked (`agentProse`): stored with the run and kept as long as it is.
  let summary = agentProse(report.summary, MAX_REPORT_SUMMARY_CHARS) ?? '…';
  const details = report.details === null ? null : agentProse(report.details, MAX_REPORT_DETAILS_CHARS);
  if (run.task === CURATION_TASK) {
    const counts = await curationOutcomeCounts(db,scope.projectId,run.id);
    const line = `${counts.obsoleted} retired · ${counts.superseded} replaced · ${counts.consolidated} merged`;
    summary = `${summary.slice(0,MAX_REPORT_SUMMARY_CHARS-line.length-1)}\n${line}`;
  }
  return (await insertReport(db, scope, { ...report, summary, details, audit }, caller)) ? { recorded: true, auditError, auditRepairs } : { recorded: false, reason: 'unheld' };
}

/**
 * What a status write answers on a run that has already ended, or nothing when the run is still open.
 *
 * A repeat of the ending the row carries is the same close arriving twice, and it is answered as applied: the row says
 * what the caller asked it to say. A DIFFERENT ending is the race, and it is refused by name: the row's own stands.
 */
export function endedAnswer(status: string | undefined, posted: unknown): { changed: 0; applied: boolean; reason?: 'terminal' } | null {
  if (!terminalRun(status)) return null;
  return status === posted ? { changed: 0, applied: true } : { changed: 0, applied: false, reason: 'terminal' };
}

/** Resolve a runtime ending against the task's persisted evidence. */
export async function decideRunEnd(
  db: RelationalStore, scope: ProjectKey, run: RunRow, reportedStatus: FinishedRunStatus, error: string | null,
): Promise<{ status: FinishedRunStatus; unmet: string | null; endedNote: string | null }> {
  const harnessError = reportedStatus === runStatus.key.failed && parseRunError(error ?? '')?.stop === 'error' && closeRuleFor(run.task) !== undefined;
  if (reportedStatus !== runStatus.key.completed && !harnessError) return { status: reportedStatus, unmet: null, endedNote: null };
  const unmet = await runCloseRefusal(db, scope, run);
  if (harnessError && unmet === RUN_CLOSE_ERROR) return { status: runStatus.key.failed, unmet: null, endedNote: null };
  return { status: unmet === null ? runStatus.key.completed : runStatus.key.failed, unmet, endedNote: harnessError && unmet === null ? LATE_HARNESS_ERROR_NOTE : null };
}

/** Preserve the harness ending separately from the task's status and error. */
export function runEndingContext(endedNote: string | null, error: string | null, offered?: HarnessStop | null): Record<string, string> {
  const parsed = parseRunError(error ?? '');
  const stop = parsed?.stop === 'error' ? parseHarnessStop(offered) ?? harnessStopFromError(error!) : null;
  return {
    ...(endedNote === null ? {} : { [ENDED_NOTE_KEY]: endedNote }),
    ...(stop === null ? {} : { [HARNESS_STOP_KEY]: JSON.stringify(stop) }),
  };
}

/** Emit the retained diagnostic only after a terminal write lands. */
export function emitLateHarnessError(projectId: string, run: Pick<RunRow, 'id' | 'task'>, context?: Readonly<Record<string, string>>): void {
  if (context?.[ENDED_NOTE_KEY] !== LATE_HARNESS_ERROR_NOTE) return;
  const stop = parseHarnessStop(JSON.parse(context[HARNESS_STOP_KEY]!));
  emit({ kind: 'run_late_harness_error', runId: run.id, projectId, task: run.task, code: stop!.code });
}
