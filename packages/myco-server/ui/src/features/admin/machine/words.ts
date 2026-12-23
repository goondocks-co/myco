import { runStatus, type RunStatus } from '@goondocks/myco-shared/vocabulary';
/**
 * A machine in words: the one verdict its page leads with, whose it is and since when, and what its runner is doing.
 * Every phrase comes from what the server read of the machine's sign-ins and of the runner registered on it; nothing
 * is said of a machine that the server did not record.
 */
import { heldRun, type FleetRun, type RunnerFleetRecord } from '@goondocks/myco-shared/runner-fleet';
import { agoWords, dayWords, isInstant } from '@goondocks/myco-shared/time-words';
import type { HealthTone } from '../../../design';
import type { Machine } from '../machines';
import { taskWords } from '../workers';

/** How long after a machine last captured anything it reads as capturing. */
export const CAPTURING_MS = 86_400_000;

/** The facts of a machine's sign-ins a verdict reads. */
export type ClaimFacts = Pick<Machine, 'standing' | 'lastCaptureAt' | 'firstSeenAt' | 'stoppedBy'>;
/** The facts of a runner registration a verdict reads. */
export type RunnerFacts = Pick<RunnerFleetRecord, 'state' | 'display' | 'busy' | 'lastSeenAt' | 'removedAt' | 'createdAt' | 'lastCompleted' | 'lastFailed' | 'lastAttempted' | 'readiness' | 'offers' | 'awaitingReplacement'> & {
  /** Why it is not ready is a login's state, which this reader may not see. */
  reasonHidden?: boolean;
};

const LOGIN_REASONS: ReadonlySet<string | undefined> = new Set(['credential_unavailable', 'out_of_credit', 'invalid_key', 'not_signed_in']);
const noneSignedIn = (runner: Pick<RunnerFleetRecord, 'offers'>): boolean => runner.offers !== null && runner.offers.every((offer) => !offer.authenticated);

/** The runner as its reader may see it: how a login stands is an administrator's to know. */
export function asRead<Runner extends RunnerFacts>(runner: Runner, admin: boolean): Runner {
  return admin || !(LOGIN_REASONS.has(runner.readiness.code) || noneSignedIn(runner)) ? runner : { ...runner, reasonHidden: true };
}

/** What a machine's page leads with: one word or phrase, its tone, and one sentence. */
export interface Verdict {
  label: string;
  tone: HealthTone;
  line: string;
}

/** How a runner's run ended, as its head records it; `started` is a run with no outcome reported. */
type RunOutcome = 'ran' | 'failed' | 'skipped' | 'started';
const ATTEMPT_OUTCOMES: Readonly<Record<RunStatus, RunOutcome>> = { pending: 'started', running: 'started', queued: 'started', completed: 'ran', failed: 'failed', skipped: 'skipped' };

/** A runner busy with a run its reader may not see: that it works is all that may be told. */
const WORKING = 'Working';

/** A runner's latest run whatever its outcome, in one phrase, or what it is running now. */
export function lastRunWords(runner: Pick<RunnerFleetRecord, 'busy' | 'lastCompleted' | 'lastFailed' | 'lastAttempted'>, now: number): string {
  const held = heldRun(runner.busy);
  if (runner.busy !== null) return held === null ? WORKING : `Running ${taskWords(held.task)} now`;
  const latest = latestRun(runner);
  if (latest === null) return 'Has not run anything yet';
  const task = taskWords(latest.run.task);
  const when = agoWords(latest.run.endedAt ?? latest.run.at, now);
  switch (latest.outcome) {
    case 'unknown': return `${task} · ${latest.run.status} · ${when}`;
    case 'ran': return `Last ran ${task} ${when}`;
    case 'failed': return `Last run, ${task}, failed ${when}`;
    case 'skipped': return `Last run, ${task}, was skipped ${when}`;
    case 'started': return `Last started ${task} ${when}, with no outcome reported`;
  }
}

function attemptOutcome(status: string): RunOutcome | 'unknown' {
  if (status === 'attempted') return 'started';
  return runStatus.has(status) ? ATTEMPT_OUTCOMES[status] : 'unknown';
}

/** The runner's latest run, told by how it ended where it ended. */
function latestRun(runner: Pick<RunnerFleetRecord, 'lastCompleted' | 'lastFailed' | 'lastAttempted'>): { run: FleetRun; outcome: RunOutcome | 'unknown' } | null {
  const runs: Array<{ run: FleetRun; outcome: RunOutcome | 'unknown' }> = [
    ...(runner.lastCompleted === null ? [] : [{ run: runner.lastCompleted, outcome: 'ran' as const }]),
    ...(runner.lastFailed === null ? [] : [{ run: runner.lastFailed, outcome: 'failed' as const }]),
    ...(runner.lastAttempted === null ? [] : [{ run: runner.lastAttempted, outcome: attemptOutcome(runner.lastAttempted.status) }]),
  ];
  const ended = new Set(runs.filter(({ run }) => run !== runner.lastAttempted).map(({ run }) => run.runId));
  return runs.filter(({ run }) => run !== runner.lastAttempted || !ended.has(run.runId))
    .reduce<(typeof runs)[number] | null>((best, next) => (best === null || next.run.at > best.run.at ? next : best), null);
}

/** What a runner is doing or last did, in one phrase: its run, why it is not ready, or when it was last seen. */
export function runnerDoing(runner: RunnerFacts & Pick<RunnerFleetRecord, 'state'>, now: number = Date.now()): string {
  if (runner.state === 'removed') return 'Removed; it can no longer run work';
  if (runner.awaitingReplacement === true && runner.state === 'enabled') return 'Waiting for the replacement to check in';
  if (runner.state === 'paused') return runner.busy ? 'Paused; finishing its current run' : 'Paused; it takes no new work';
  if (runner.busy !== null) {
    const held = heldRun(runner.busy);
    if (held === null) return WORKING;
    const work = held.task === 'title-summary' ? 'Writing a title' : held.task === 'extract-curate' ? 'Learning from sessions' : held.task === 'canopy-map' ? 'Updating a code map' : `Running ${taskWords(held.task)}`;
    return `${work}${held.projectName ? ` for ${held.projectName}` : ''}, started ${agoWords(held.at, now)}`;
  }
  if (runner.display === 'Not ready') {
    if (runner.reasonHidden === true) return 'Not ready; an administrator can see why';
    switch (runner.readiness.code ?? runner.readiness.state) {
      case 'settling': return 'Settling after waking';
      case 'updating': return 'Finishing an update';
      case 'registration': return 'Waiting for registration approval';
      case 'user_active': return 'Waiting until the machine is idle';
      case 'incompatible': return 'Its agent needs an update';
      case 'credential_unavailable': return 'Waiting for a usable key';
      case 'out_of_credit': return 'Waiting for API credit';
      case 'invalid_key': return 'Waiting for a valid key';
      case 'not_signed_in': return 'No signed-in agent';
      case 'agent_unavailable': return 'No agent chosen can run here';
      case 'ready': case 'unknown': break;
    }
    if (noneSignedIn(runner)) return 'No signed-in agent';
    return 'Not ready, for a reason it didn’t report';
  }
  if (runner.display === 'Never contacted') return 'It hasn’t checked in since it was registered';
  if (runner.display === 'Offline') return `Not seen lately; last seen ${agoWords(runner.lastSeenAt, now)}`;
  return lastRunWords(runner, now);
}

/** When something last happened on the machine: its latest capture or run, else when it first signed in or was registered. */
function quietSince(claim: ClaimFacts | null, runners: readonly RunnerFacts[]): number {
  const times = [claim?.lastCaptureAt ?? null, ...runners.map((runner) => latestRun(runner)?.run.at ?? null)].filter((at): at is number => at !== null);
  if (times.length > 0) return Math.max(...times);
  return claim?.firstSeenAt ?? (runners.length === 0 ? 0 : Math.min(...runners.map((runner) => runner.createdAt)));
}

const isLive = (runner: RunnerFacts): boolean => runner.state !== 'removed';

/** A runner's phrase, named when the machine has more than one registration. */
const named = (runner: RunnerFacts & { name?: string }, several: boolean, now: number): string =>
  `${several && runner.name !== undefined ? `${runner.name}: ` : ''}${runnerDoing(runner, now)}`;

/**
 * The verdict a machine's page leads with, from its sign-ins (`claim`), every runner registration bound to it. Working while one of them holds a run, Capturing while its agents sent something in the last day,
 * Online while one waits for work, Quiet since its last activity when paused or not ready or only signed in, Offline
 * when none was seen lately or its sign-in lapsed, and Removed when nothing on it may send or take work.
 */
export function machineVerdict(claim: ClaimFacts | null, runners: readonly (RunnerFacts & { name?: string })[], now: number = Date.now(),
  nameOf: (id: string | null) => string | null = () => null): Verdict {
  const live = runners.filter(isLive);
  const several = live.length > 1;
  const signedIn = claim !== null && claim.standing === 'allowed';
  const capturing = signedIn && claim.lastCaptureAt !== null && now - claim.lastCaptureAt < CAPTURING_MS;
  const busy = live.filter((runner) => runner.busy !== null);
  if (busy.length > 0) return { label: 'Working', tone: 'ok', line: `${busy.map((runner) => named(runner, several, now)).join('. ')}.` };
  if (capturing) return { label: 'Capturing', tone: 'ok', line: `Last captured ${agoWords(claim.lastCaptureAt, now)}.` };
  const online = live.filter((runner) => runner.display === 'Online');
  if (online.length > 0) return { label: 'Online', tone: 'ok', line: `Waiting for work. ${online.map((runner) => named(runner, several, now)).join('. ')}.` };
  const quietAt = quietSince(claim, live);
  const since = isInstant(quietAt) ? `Quiet since ${dayWords(quietAt, now)}` : 'Quiet';
  const held = live.filter((runner) => runner.display === 'Paused' || runner.display === 'Not ready');
  if (held.length > 0) {
    return { label: since, tone: held.some((runner) => runner.display === 'Not ready') ? 'warn' : 'faint', line: `${held.map((runner) => named(runner, several, now)).join('. ')}.` };
  }
  if (live.length > 0) {
    const capture = !signedIn ? '' : claim.lastCaptureAt === null ? ' Nothing captured from it lately.' : ` Last captured ${agoWords(claim.lastCaptureAt, now)}.`;
    return { label: 'Offline', tone: 'faint', line: `${live.map((runner) => named(runner, several, now)).join('. ')}.${capture}` };
  }
  if (signedIn) {
    return { label: since, tone: 'faint', line: claim.lastCaptureAt === null ? 'Nothing captured from it lately.' : `Last captured ${agoWords(claim.lastCaptureAt, now)}.` };
  }
  if (claim?.standing === 'expired') return { label: 'Offline', tone: 'faint', line: 'Its sign-in expired, so it sends nothing now.' };
  if (claim?.standing === 'replayed') return { label: 'Removed', tone: 'faint', line: 'Stopped: its sign-in was used from two places.' };
  if (claim?.standing === 'stopped') {
    const by = nameOf(claim.stoppedBy);
    return { label: 'Removed', tone: 'faint', line: `Stopped${by === null ? '' : ` by ${by}`}; it can’t send anything now.` };
  }
  const removedAt = Math.max(0, ...runners.map((runner) => runner.removedAt ?? 0));
  return { label: 'Removed', tone: 'faint', line: `Removed ${removedAt === 0 ? '' : `${agoWords(removedAt, now)} `}as a runner; it can no longer take work.` };
}

/** Whose a machine is and since when: its sign-ins' member and first sign-in, else who registered its runner and when. */
export function ownerWords(owner: { memberId: string | null; viewerId: string | null; name: string | null }, since: { at: number; registered: boolean }, now: number = Date.now()): string {
  const whose = owner.memberId !== null && owner.memberId === owner.viewerId ? 'Yours' : owner.name === null ? null : `${owner.name}’s`;
  if (since.registered) return `Registered as a runner ${dayWords(since.at, now)}${whose === null ? '' : `, ${whose === 'Yours' ? 'by you' : `by ${owner.name}`}`}.`;
  return `${whose ?? 'A teammate’s'}, first signed in ${dayWords(since.at, now)}.`;
}
