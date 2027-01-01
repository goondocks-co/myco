/**
 * Capture held for a repository that is not in its folder now: the folder is gone, or another repository took it over.
 * Nothing there can be connected, so the remote noted with the capture decides. It goes to the Project that holds that
 * remote (`deliverAway`). Where no Project this person is in does, they are asked under "Needs you", once for each
 * repository however many folders it was in (`reportAway`). Connecting it there gives the remote a Project, and the
 * next look sends everything.
 */
import path from 'node:path';
import { projectRemoteName, REPORT_UNCAPTURED_PATH } from '@goondocks/myco-shared/member-protocol';
import {
  askedAbout, autoJoinDir, autoJoinLeavesFor, forgetAutoJoinState, leftForConnection, nextAttemptAfter, placeRepository, readAutoJoinState, rootKeyFor, rootKeysFor, takeRepositoryLock, UNCAPTURED_REPORT_INTERVAL_MS, writeAutoJoinState,
} from '../member/auto-join.js';
import { drainEntryBacklog, handOver } from '../member/backlog.js';
import { decidedOtherwise, deliverHeld, noteLooked } from '../member/held-remote.js';
import { partFolder } from '../member/moved-repository.js';
import type { AutoJoinLeaves } from '../member/machine-settings.js';
import { listHeldJoins, recordJoinEvidence, type HeldJoin } from '../member/pending.js';
import { readDeploymentMembership, type DeploymentMembership } from '../member/registry.js';
import { retirement, routingEntry } from '../member/routing.js';
import { ensureMemberDir, readPrivateJson, reportSkippedPrivateFile, writePrivateFileAtomic } from '../member/store.js';
import { sha256 } from '../utils/sha256.js';
import { FOLDERS_UNREAD, isolateRepository, openJoinRequests, projectOf, refreshJoinSettings, withdrawReport, type AttemptRun, type AutoJoinResult } from './join-run.js';

/** What one person's "Needs you" names a repository by that is in no folder: its remote as the Deployment names it, for each of them apart. */
const awayKey = (remote: string, memberId: string | undefined): string => sha256(JSON.stringify(['remote', projectRemoteName(remote), memberId])).slice(0, 32);

/** Whether the person signed in dismissed the question about a repository that is in no folder. */
export const dismissedAway = (remote: string, memberId: string | undefined, leaves: Pick<AutoJoinLeaves, 'dismissedRoots'>): boolean => Object.hasOwn(leaves.dismissedRoots, awayKey(remote, memberId));

/** What the person chose for the folder it was in, for the repository where it was moved to, or for its remote when they were asked about that. */
function standingOf({ root, rootKey: heldKey, serverUrl, from }: HeldJoin, memberId: string | undefined, mycoHome: string, projectId?: string) {
  // It may be held under an earlier key of the folder, and what was chosen for it since be under the one it has now.
  const current = rootKeyFor(root, mycoHome), rootKey = rootKeysFor(root, mycoHome).includes(heldKey) ? current : heldKey;
  const leaves = autoJoinLeavesFor(rootKey, serverUrl, mycoHome);
  const connectTo = leaves.connectRoots[rootKey] ?? null;
  const asked = askedAbout({ root, rootKey }, leaves, mycoHome) && !Object.hasOwn(leaves.dismissedRoots, heldKey) && !dismissedAway(from!.remote!, memberId, leaves);
  return { leaves, connectTo, left: leftForConnection(rootKey, mycoHome, connectTo), asked: asked && !decidedOtherwise(from, { serverUrl, projectId }, mycoHome) };
}

/**
 * Send what was held to the Project that holds its remote. Nothing is connected and no Project is created. It stays
 * held, and rests before it is asked about again, where no Project this person is in holds the remote, and where they
 * keep the folder out, are never asked about it or chose another Project.
 */
export async function deliverAway(held: HeldJoin, membership: DeploymentMembership, run: AttemptRun): Promise<AutoJoinResult> {
  const lock = takeRepositoryLock(held.rootKey, run.mycoHome);
  if (lock === null) return { root: held.root, result: 'busy' };
  try { return await deliver(held, membership, run); }
  finally { lock.release(); }
}

async function deliver(held: HeldJoin, membership: DeploymentMembership, run: AttemptRun): Promise<AutoJoinResult> {
  const { mycoHome, now } = run;
  const { root, rootKey, serverUrl } = held, remote = held.from!.remote!;
  const rest = (): AutoJoinResult => {
    noteLooked(held, membership.tokenId, { mycoHome, now: now() });
    // It was answered: a failure before that is over. A report the Deployment still lists is withdrawn by its state.
    const state = readAutoJoinState(rootKey, mycoHome, serverUrl);
    if (state?.outcome === 'unreachable' && state.reportedAt === undefined) forgetAutoJoinState(rootKey, mycoHome);
    return { root, result: 'silent' };
  };
  await refreshJoinSettings(membership, run);
  const { leaves, connectTo, left, asked } = standingOf(held, membership.memberId, mycoHome);
  if (left === 'busy') return { root, result: 'busy' };
  if (left !== 'ready' || !asked) return rest();
  const holder: Awaited<ReturnType<typeof projectOf>> = leaves.foldersKnown ? await projectOf(remote, membership, run)
    : { ok: false, error: { code: 'settings_unread', message: FOLDERS_UNREAD } };
  const previous = readAutoJoinState(rootKey, mycoHome, serverUrl);
  if (!holder.ok) {
    const { code, message, hold } = holder.error;
    const repeats = previous?.outcome === 'unreachable' ? (previous.repeats ?? 1) + 1 : 1;
    writeAutoJoinState({ root, rootKey, label: previous?.label ?? path.basename(root), serverUrl, attemptAt: now(), memberId: membership.memberId,
      nextAttemptAt: nextAttemptAfter(now(), repeats), repeats, placement: placeRepository({ root, rootKey }, leaves), connectTo,
      reportedAt: previous?.reportedAt, reportedHeld: previous?.reportedHeld, replaced: previous?.replaced, outcome: 'unreachable', detail: message, hold }, mycoHome);
    if (hold !== undefined) recordJoinEvidence([rootKey], serverUrl, 'held', membership, { mycoHome, now: now() });
    return { root, result: 'unreachable', reason: code, ...(hold === undefined ? {} : { hold }) };
  }
  if (holder.value === null) return rest();
  const { projectId } = holder.value, route = { serverUrl, projectId };
  // What they chose for the folder stands over what its remote says, and so does what changed while this asked.
  const after = standingOf(held, membership.memberId, mycoHome, projectId), login = readDeploymentMembership(serverUrl, mycoHome);
  if (after.left === 'busy' || login?.memberId !== membership.memberId) return { root, result: 'busy' };
  if (after.left !== 'ready' || !after.asked || (after.connectTo ?? '') !== '' && after.connectTo !== projectId || retirement(route, mycoHome)) return rest();
  // What they chose for the folder was this repository's. Once nothing of it is held here, nothing else would tell it from the next one there.
  if ((held.before || after.connectTo !== null) && rootKeysFor(root, mycoHome).includes(rootKey) && partFolder(root, mycoHome, now()) === 'busy') return { root, result: 'busy' };
  const moved = deliverHeld(held, route, { mycoHome, now: now() });
  // It is back in its folder: the join is the ordinary one again.
  if (moved === null) return { root, result: 'busy' };
  // What could not be moved is not rested, so a later pass takes it.
  if (moved.sessions === 0) return { root, result: 'silent' };
  // A report the Deployment still lists is withdrawn by the state kept with it.
  if (previous !== null && previous.reportedAt === undefined) forgetAutoJoinState(rootKey, mycoHome);
  const entry = routingEntry(route, mycoHome);
  const sent = entry !== null && await drainEntryBacklog(entry, { mycoHome, fetch: run.fetch, now, machineId: entry.machineId }).then(() => true, (error: unknown) => {
    (run.stderr ?? console.error)(`Myco kept what was held for ${root} to send to ${projectId} later: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  });
  handOver(route, { mycoHome, now, spawn: run.spawn, untried: !sent });
  return { root, result: 'delivered', projectId, moved: moved.records };
}

/** What a request ends with where the Deployment said nothing of what was asked. */
const NO_ANSWER: ReadonlySet<string> = new Set(['timeout', 'unreachable', 'deferred', 'unauthorized', 'unavailable']);

/** When a repository was last reported for a person, with how many sessions, and whether the Deployment lists it. */
interface AwayReport { serverUrl: string; memberId?: string; rootKey: string; at: number; sessions: number; listed: boolean }

const reportsFile = (mycoHome: string): string => path.join(autoJoinDir(mycoHome), 'away-reports.json');

function readReports(mycoHome: string): AwayReport[] {
  const file = reportsFile(mycoHome), read = readPrivateJson<{ reports?: AwayReport[] }>(file);
  if (read.ok && Array.isArray(read.value?.reports)) return read.value.reports;
  if (!read.ok && read.reason !== 'missing') reportSkippedPrivateFile('away reports', file, read);
  return [];
}

/** One repository whose sessions wait, wherever its folders were, and who they wait for. */
interface AwayRepository { membership: DeploymentMembership; rootKey: string; remote: string; sessions: Set<string> }

const reportKey = (serverUrl: string, rootKey: string): string => `${serverUrl} ${rootKey}`;

/**
 * The repositories whose capture waits for a Project of the person signed in, by server and remote: none of a folder they
 * decided about. `unread` where what they decided could not be read for one, which may be any of them.
 */
async function awayRepositories(mycoHome: string, now: number, err: (line: string) => void): Promise<{ waiting: Map<string, AwayRepository>; unread: boolean }> {
  const waiting = new Map<string, AwayRepository>();
  let unread = false;
  for (const held of listHeldJoins({ mycoHome, now })) {
    const membership = readDeploymentMembership(held.serverUrl, mycoHome);
    if (!held.away || held.sessions.length === 0 || membership === null) continue;
    if (held.memberId !== membership.memberId) { unread = true; continue; }
    const standing = await isolateRepository(held.root, err, async () => standingOf(held, membership.memberId, mycoHome));
    if (standing === undefined || standing.left === 'busy') { unread = true; continue; }
    if (standing.left !== 'ready' || !standing.asked || (standing.connectTo ?? '') !== '') continue;
    const remote = held.from!.remote!, rootKey = awayKey(remote, membership.memberId), key = reportKey(held.serverUrl, rootKey);
    const same = waiting.get(key) ?? { membership, rootKey, remote, sessions: new Set<string>() };
    for (const session of held.sessions) same.sessions.add(session);
    waiting.set(key, same);
  }
  return { waiting, unread };
}

/**
 * Keep "Needs you" right about the repositories whose sessions wait here with no Project to go to: each is reported once
 * a day, and when more sessions wait, and withdrawn once nothing waits for it. What is reported for one person is left
 * for them while another is signed in. True where `deadline` left some undone.
 */
export async function reportAway(run: AttemptRun, err: (line: string) => void, deadline: number): Promise<boolean> {
  const { mycoHome, now } = run;
  const before = readReports(mycoHome), { waiting, unread } = await awayRepositories(mycoHome, now(), err);
  const reports = new Map(before.map((report) => [reportKey(report.serverUrl, report.rootKey), report]));
  const over = unread ? [] : before.filter((report) => !waiting.has(reportKey(report.serverUrl, report.rootKey)));
  let more = false;
  for (const report of over) {
    if (now() >= deadline) { more = true; break; }
    const membership = readDeploymentMembership(report.serverUrl, mycoHome);
    if (membership === null || membership.memberId !== report.memberId) continue;
    await isolateRepository('held sessions', err, async () => {
      const opened = report.listed ? await openJoinRequests(membership, run) : null;
      const refusal = opened === null ? null : opened.ok ? (await withdrawReport(opened.value, report.rootKey, 'withdrawn'))?.message ?? null : opened.error.message;
      if (refusal === null) reports.delete(reportKey(report.serverUrl, report.rootKey)); else err(`held sessions: ${refusal}`);
    });
  }
  for (const [key, one] of waiting) {
    const last = reports.get(key), sessions = one.sessions.size;
    if (last !== undefined && sessions <= last.sessions && now() - last.at < UNCAPTURED_REPORT_INTERVAL_MS) continue;
    if (now() >= deadline) { more = true; break; }
    const listed = await isolateRepository(one.remote, err, () => tell(one, run));
    const { serverUrl, memberId } = one.membership;
    if (listed !== undefined && listed !== null) reports.set(key, { serverUrl, memberId, rootKey: one.rootKey, at: now(), sessions, listed });
  }
  const after = [...reports.values()];
  if (JSON.stringify(after) !== JSON.stringify(before)) {
    ensureMemberDir(autoJoinDir(mycoHome), mycoHome);
    writePrivateFileAtomic(reportsFile(mycoHome), `${JSON.stringify({ reports: after })}\n`);
  }
  return more;
}

/** Report one repository that waits: whether the Deployment lists it, or null where it was not told, or said nothing of it. */
async function tell({ membership, rootKey, remote, sessions }: AwayRepository, run: AttemptRun): Promise<boolean | null> {
  if (!autoJoinLeavesFor(rootKey, membership.serverUrl, run.mycoHome).foldersKnown) return null;
  const holder = await projectOf(remote, membership, run);
  // Not known now, or a Project of theirs holds it: the next look sends it.
  if (!holder.ok || holder.value !== null) return null;
  const opened = await openJoinRequests(membership, run);
  if (!opened.ok) return null;
  // One they said never to ask about is not listed, and is no failure.
  const told = await opened.value.post(REPORT_UNCAPTURED_PATH, { rootKey, label: remote.split('/').at(-1)!, remote: `https://${remote}`, held: 'held', sessions: sessions.size, reason: 'folder_gone' }, { acceptUnchanged: true });
  if (!told.ok && (told.error.hold !== undefined || NO_ANSWER.has(told.error.code))) return null;
  return told.ok && told.value.persisted === true;
}
