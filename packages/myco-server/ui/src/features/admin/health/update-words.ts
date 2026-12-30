/**
 * A server update in words: which release is out, where the last request stands and what to do next. Every state,
 * result, reason and refusal in the shared contract has a sentence here, and a word a newer server sends that this page
 * does not know gets a general one. The next step is the server's own sentence, shown as sent.
 */
import type { UpdateConflict, UpdateReason } from '@goondocks/myco-shared/server-update';
import type { OperatorTarget } from '@goondocks/myco-shared/github-app-setup';
import { olderThanServing, possiblyStuck, serverCommand, serverTarget, UPDATE_OVERDUE_MS } from '@goondocks/myco-shared/server-update-words';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { errorWords, type Tone } from '../../../design';
import { ApiError } from '../../../lib/api';
import type { ServerUpdateRequest, ServerUpdateState } from './wire';

const MACHINE_UPDATE_COMMAND = 'myco update';

/** The machine that keeps the server up to date, where its name is not known. */
export const OPERATOR = 'the machine that keeps this server up to date';

const sentence = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);

/** The release the server runs, as a name. */
export const releaseName = (release: string): string => (release === 'source' ? 'a development build' : release);

/** Whether a newer release is out: the server names one only when it is newer than its own, or the same. */
export function newerRelease({ newestRelease, release }: Pick<ServerUpdateState, 'newestRelease' | 'release'>): string | null {
  return newestRelease === release ? null : newestRelease;
}

/** The machine looks by itself while it is in use, so a look older than two days says nothing of today. */
const LOOK_CURRENT_MS = 2 * 86_400_000;

/** Whether the server's machine has been out of contact so long that it doesn't look by itself now. */
export const outOfContact = ({ lastSeenAt }: NonNullable<ServerUpdateState['operator']>, now: number): boolean =>
  lastSeenAt === null || now - lastSeenAt > LOOK_CURRENT_MS;

/** Whether the last look was made on the channel the server follows now. */
const onChannel = ({ channel, lastLook }: Pick<ServerUpdateState, 'channel' | 'lastLook'>): boolean =>
  lastLook != null && typeof channel === 'string' && lastLook.channel === channel;

/** Whether a recent look on the server's channel found nothing newer than it runs. */
export const upToDate = (state: ServerUpdateState, now: number): boolean =>
  newerRelease(state) === null && onChannel(state) && now - state.lastLook!.at < LOOK_CURRENT_MS
    && (state.lastLook!.release === null || olderThanServing(state.release, state.lastLook!.release) !== true);

/** When the server's machine last looked for a release, on which channel, and what it found. */
function lookedWords(state: ServerUpdateState, { machine, now }: Pick<RequestNames, 'machine' | 'now'>): string {
  const look = state.lastLook, who = machine ?? sentence(OPERATOR);
  if (state.operator === null) return 'No machine looks for newer releases.';
  if (look == null) return `When ${machine ?? OPERATOR} last looked for a newer release isn’t known.`;
  if (!onChannel(state)) return `${who} last looked ${agoWords(look.at, now)}, on the ${String(look.channel)} channel. What is out on this one isn’t known yet.`;
  const found = look.release !== null && olderThanServing(state.release, look.release) === true ? look.release : null;
  return `${who} looked ${agoWords(look.at, now)} and found ${found ?? 'nothing newer'}.`;
}

/** The channel the server follows, the newest release seen on it, and the look that says so. */
export function releaseWords(state: ServerUpdateState, names: Pick<RequestNames, 'machine' | 'now'>): string {
  const newer = newerRelease(state);
  return [typeof state.channel === 'string' ? `It follows the ${state.channel} channel.` : null, newer === null ? null : `${newer} is available.`, lookedWords(state, names)]
    .filter((part) => part !== null).join(' ');
}

/** Whether the server's machine said that it leaves what is asked here until someone runs the command there. */
export const leavesRequests = ({ operator }: Pick<ServerUpdateState, 'operator'>): boolean => operator?.picksUp === false;
const LEAVES_REQUESTS = 'That machine doesn’t pick up requests by itself. Run the command below there.';

/** Whether the server's machine can be asked to look now: one is bound that picks requests up, nothing it was asked is still open, and the server says when it was asked. */
export const canAskToLook = (state: ServerUpdateState): boolean =>
  state.operator !== null && !leavesRequests(state) && state.manualUpdate === undefined && state.lookAskedAt === null;

/** What a look does while automatic updates are on. */
export const LOOK_INSTALLS = 'Automatic updates are on, so a look also installs what it finds.';

/** A look that waits for the server's machine, with the command to run there where that machine may not get to it; null while none waits. */
export function waitingLookWords(state: ServerUpdateState, { machine, now }: Pick<RequestNames, 'machine' | 'now'>): { detail: string; command: string | null } | null {
  const { lookAskedAt: asked, operator, release } = state;
  if (asked == null || operator === null) return null;
  const who = machine ?? OPERATOR, command = serverCommand('update', serverTarget(state.target));
  const waits = `A look for a new release was asked for ${agoWords(asked, now)} and waits for ${who}.`;
  if (state.lastRequest?.state === 'pending' || state.lastRequest?.state === 'accepted') return { detail: `${waits} It comes after the update that is open.`, command: null };
  if (leavesRequests(state)) return { detail: `${waits} ${LEAVES_REQUESTS}`, command };
  // A machine on an older Myco than the server's may not know what a look is.
  if (operator.memberRelease === null || olderThanServing(operator.memberRelease, release) === true) {
    return { detail: `${waits} ${operator.memberRelease === null ? 'It has not said which Myco it runs' : `It runs Myco ${operator.memberRelease}, older than this server`}, so it may not look by itself.`, command };
  }
  if (operator.lastSeenAt === null || now - operator.lastSeenAt > UPDATE_OVERDUE_MS) {
    return { detail: `${waits} That machine is not in contact now. It looks when it next is.`, command };
  }
  if (now - asked > UPDATE_OVERDUE_MS) return { detail: `${waits} That machine is in contact but has not looked.`, command };
  return { detail: `${waits} It looks at its next contact.`, command: null };
}

/** What Update now means for the jobs that are running; null while none is, or where the server does not say. */
export function runningJobsWords({ runningJobs = 0, target }: Pick<ServerUpdateState, 'runningJobs' | 'target'>): string | null {
  if (runningJobs === 0) return null;
  const one = runningJobs === 1, running = one ? '1 job is running.' : `${runningJobs.toLocaleString()} jobs are running.`;
  if (target === 'local') return `${running} ${one ? 'It carries' : 'They carry'} on once the server is back.`;
  return `${running} An update that has to stop ${one ? 'it does so at once, and it starts again by itself' : 'them does so at once, and they start again by themselves'} afterwards.`;
}

const REASONS: Readonly<Record<UpdateReason, string>> = {
  manual_update: 'This server can’t update itself.',
  invalid_release: 'That isn’t a published Myco release.',
  older_release: 'That release is older than the one this server runs.',
  wrong_channel: 'That release isn’t on this server’s channel.',
  invalid_serving_release: 'Which release this server runs couldn’t be read.',
  unsupported_protocol: 'The machine’s own Myco can’t carry out this request.',
  unavailable: 'The release couldn’t be found for that machine.',
  login_required: 'The machine’s login has ended.',
  missing_permission: 'The machine’s account isn’t allowed to update this server.',
  verification_failed: 'The release didn’t pass its checks, so it wasn’t installed.',
  update_failed: 'The update didn’t finish.',
  recovery_required: 'The update stopped part way.',
  abandoned: 'The update was given up before it finished.',
};
const UNKNOWN_REASON = 'The server gave a reason this page doesn’t know.';

/** Why an update ended as it did, and the server's next step; empty for one that went well. */
function whyWords({ reason, nextStep }: Pick<ServerUpdateRequest, 'reason' | 'nextStep'>): string {
  const why = reason === null ? null : typeof reason === 'string' ? REASONS[reason] : UNKNOWN_REASON;
  return [why, nextStep === null || typeof nextStep === 'string' ? nextStep : nextStep.text].filter((part) => part !== null).join(' ');
}

/** The reasons whose next step is on this page. */
const ANSWERED_HERE: ReadonlySet<ServerUpdateRequest['reason']> = new Set<UpdateReason>(['invalid_release', 'older_release', 'wrong_channel']);

/** What only the machine can say or do about a refusal, as a command to run there; null where the next step is on this page. */
function refusedCommand(reason: ServerUpdateRequest['reason'], target: OperatorTarget | null): string | null {
  if (ANSWERED_HERE.has(reason)) return null;
  if (reason === 'manual_update') return serverCommand('update', target);
  return reason === 'unsupported_protocol' ? MACHINE_UPDATE_COMMAND : serverCommand('status', target);
}

/** Where the last request stands: a word for its chip, one sentence, what to do about it, and a command where only a machine can act. */
export interface RequestWords { answer: string; tone: Tone; title: string; detail: string; command: string | null }

/** Who the words name: the machine that updates the server and when it was last in contact, and a member by id. */
export interface RequestNames { machine: string | null; now: number; member: (id: string) => string }
type RequestState = Pick<ServerUpdateState, 'channel' | 'manualUpdate' | 'operator' | 'target'>;

/** Whether a waiting request names a channel the server no longer follows, so the machine will refuse it. */
const offChannel = (request: ServerUpdateRequest, { channel }: Pick<ServerUpdateState, 'channel'>): boolean =>
  typeof request.channel === 'string' && typeof channel === 'string' && request.channel !== channel;

/** What a waiting request waits for, and what the machine does with it: it is checked at its next contact, not promised. */
function waitingWords(request: ServerUpdateRequest, server: RequestState, { machine, now }: RequestNames): string {
  if (server.manualUpdate !== undefined) return `This server can’t be updated from here. ${server.manualUpdate}`;
  const seen = server.operator?.lastSeenAt ?? null;
  const waits = `Waiting for ${machine ?? OPERATOR}, ${seen === null ? 'not seen yet' : `last seen ${agoWords(seen, now)}`}.`;
  if (offChannel(request, server)) return `${waits} It will refuse this request: the release was asked for on the ${String(request.channel)} channel, and the server now follows ${String(server.channel)}. Cancel it.`;
  if (leavesRequests(server)) return `${waits} ${LEAVES_REQUESTS}`;
  return `${waits} That machine checks the request when it is next in contact, and finishes any update of its own first.`;
}

export function requestWords(request: ServerUpdateRequest, server: RequestState, names: RequestNames): RequestWords {
  const { machine, now, member } = names;
  const { release, state, result } = request;
  const target = serverTarget(server.target);
  const update = serverCommand('update', target);
  const asked = `${request.requestedBy === null ? 'Automatic updates' : sentence(member(request.requestedBy))} asked for it ${agoWords(request.requestedAt, now)}.`;
  const words = (answer: string, tone: Tone, title: string, detail: string, command: string | null = null): RequestWords =>
    ({ answer, tone, title, detail: [detail, asked].filter((part) => part !== '').join(' '), command });
  const settled = (at: number | null): string => (at === null ? '' : ` ${agoWords(at, now)}`);
  if (state === 'pending') return words('Waiting', offChannel(request, server) ? 'warn' : 'neutral', `Update to ${release}`, waitingWords(request, server, names),
    leavesRequests(server) && server.manualUpdate === undefined && !offChannel(request, server) ? update : null);
  if (state === 'cancelled') {
    return words('Cancelled', 'neutral', `Update to ${release}`,
      `${request.cancelledBy === null ? 'Cancelled' : `${sentence(member(request.cancelledBy))} cancelled it`}${settled(request.cancelledAt)}. Nothing was changed.`);
  }
  if (state === 'accepted' && result === null) {
    if (possiblyStuck(request, now)) {
      return words('Possibly stuck', 'warn', `The update to ${release} may be stuck`,
        `${sentence(machine ?? OPERATOR)} started it${settled(request.acceptedAt)} and hasn’t said how it went. The command below finishes it or starts it again. Nothing else can be asked for here until it is settled.`, update);
    }
    return words('Updating', 'neutral', `Updating to ${release}`, `${sentence(machine ?? OPERATOR)} started it${settled(request.acceptedAt)}.`);
  }
  const why = whyWords(request);
  switch (result) {
    case 'updated': return words('Updated', 'ok', `Updated to ${release}${settled(request.reportedAt)}`, '');
    case 'no_update': return words('No change', 'ok', `This server already ran ${release}`, 'Nothing was installed.');
    case 'refused': return words('Refused', 'warn', `The update to ${release} was refused${settled(request.reportedAt)}`, why, refusedCommand(request.reason, target));
    case 'failed': return words('Failed', 'bad', `The update to ${release} failed${settled(request.reportedAt)}`, why, update);
    case 'abandoned': return words('Given up', 'warn', `The update to ${release} was given up${settled(request.reportedAt)}`, why, update);
    case 'recovery_needed':
      return words('Needs recovery', 'bad', `The update to ${release} needs recovery`, `${why} Nothing else can be asked for here until it is settled.`, update);
    case null: default:
      return words('Not known', 'neutral', `Update to ${release}`, `How it stands isn’t something this page knows. ${why}`.trim(), serverCommand('status', target));
  }
}

type Cause = UpdateConflict['cause'];
const conflictWords = (target: OperatorTarget | null): Readonly<Record<Exclude<Cause, 'manual_update'>, string>> => ({
  invalid_release: `${REASONS.invalid_release} Check again when a newer release is listed.`,
  older_release: 'This server already runs a newer release. There is nothing to update.',
  wrong_channel: 'The server’s channel changed since this page read it. Look at the release now listed, then ask again.',
  invalid_serving_release: `${REASONS.invalid_serving_release} Run ${serverCommand('status', target)} on ${OPERATOR}.`,
  no_operator: `No machine keeps this server up to date. Run ${serverCommand('update', target)} on the machine that set it up.`,
  request_open: 'An update is already waiting or running. Let it finish, or cancel it if it is still waiting.',
  serving_mismatch: `The server and ${OPERATOR} disagree on which release is running. Run ${serverCommand('status', target)} on that machine.`,
  not_pending: 'It is no longer waiting, so it can’t be cancelled. Where it stands now is shown here.',
  observation_changed: 'Something about this server changed while you asked. Look at what is shown now, then ask again.',
});

/** What the server said when it would not start or cancel an update, and what to do about it. */
export function updateRefusal(error: unknown, server: Pick<ServerUpdateState, 'target'>): string {
  if (!(error instanceof ApiError) || error.code !== 'update_conflict') return `${errorWords(error).title.replace(/\.$/, '')}.`;
  const target = serverTarget(server.target);
  const conflicts = conflictWords(target);
  const { cause, nextStep } = error.body as { cause?: unknown; nextStep?: unknown };
  const sent = typeof nextStep === 'string' ? nextStep : null;
  if (cause === 'manual_update') return `${REASONS.manual_update} ${sent ?? `Run ${serverCommand('update', target)} on its machine.`}`;
  if (typeof cause === 'string' && Object.hasOwn(conflicts, cause)) return [conflicts[cause as keyof typeof conflicts], sent].filter(Boolean).join(' ');
  return `The server would not do that now. ${sent ?? 'Look at what is shown now, then try again.'}`;
}

/** What cancelling a waiting request does, and whether the same release can be asked for again as things stand. */
export function cancelWords(release: string, state: ServerUpdateState): string {
  const stopped = `The update to ${release} won’t start, and nothing on the server changes.`;
  if (state.manualUpdate !== undefined) return `${stopped} ${state.manualUpdate}`;
  if (newerRelease(state) !== release) return stopped;
  return `${stopped} ${state.automatic
    ? 'This means not now: automatic updates are on, so the same release can be asked for again after a day.'
    : 'You can ask for it again while it is the newest release.'}`;
}

/** What automatic updates do, whether they can run here, and what turning them off cancels. */
export function automaticNote(state: Pick<ServerUpdateState, 'manualUpdate' | 'operator'>): string {
  const off = 'Turning this off cancels an automatic update that is still waiting.';
  if (state.manualUpdate !== undefined) return `Automatic updates do not run on this server. ${off}`;
  return `Asks for a newer release soon after it comes out.${state.operator === null ? ' They start once a machine keeps this server up to date.' : leavesRequests(state) ? ' They start once that machine picks up requests.' : ''} ${off}`;
}
export const CHANNEL_NOTE = 'Which releases this server takes. Stable takes finished releases, beta adds betas, and alpha adds the earliest builds. Changing it cancels an automatic update that is still waiting, and asks the server’s machine to look for a release on the new channel.';
