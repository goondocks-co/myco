/**
 * Capture held for a repository that is not in its folder now: the folder is gone, or another repository took it over.
 * Nothing there can be connected, so the remote noted with the capture decides. It goes to the Project that holds that
 * remote (`deliverAway`). Where no Project this person is in does, they are asked under "Needs you", once for each
 * repository however many folders it was in (`reportAway`). Connecting it there gives the remote a Project, and the
 * next look sends everything.
 */
import path from 'node:path';
import { REPORT_UNCAPTURED_PATH } from '@goondocks/myco-shared/member-protocol';
import {
  askedAbout, autoJoinDir, autoJoinLeavesFor, forgetAutoJoinState, leftForConnection, nextAttemptAfter, placeRepository, readAutoJoinState, takeRepositoryLock, UNCAPTURED_REPORT_INTERVAL_MS, writeAutoJoinState,
} from '../member/auto-join.js';
import { drainEntryBacklog, handOver } from '../member/backlog.js';
import { sameName } from '../member/git-folders.js';
import { decidedOtherwise, deliverHeld, noteLooked } from '../member/held-remote.js';
import { listHeldJoins, recordJoinEvidence, type HeldJoin } from '../member/pending.js';
import { readDeploymentMembership, type DeploymentMembership } from '../member/registry.js';
import { retirement, routingEntry } from '../member/routing.js';
import { ensureMemberDir, readPrivateJson, reportSkippedPrivateFile, writePrivateFileAtomic } from '../member/store.js';
import { sha256 } from '../utils/sha256.js';
import { FOLDERS_UNREAD, openJoinRequests, projectOf, refreshJoinSettings, withdrawReport, type AttemptRun, type AutoJoinResult } from './join-run.js';

/** What the person chose for the folder it was in, or for the repository where it was moved to. */
function standingOf({ root, rootKey, serverUrl, from }: HeldJoin, mycoHome: string, projectId?: string) {
  const leaves = autoJoinLeavesFor(rootKey, serverUrl, mycoHome);
  const connectTo = leaves.connectRoots[rootKey] ?? null;
  return { leaves, connectTo, left: leftForConnection(rootKey, mycoHome, connectTo), asked: askedAbout({ root, rootKey }, leaves, mycoHome) && !decidedOtherwise(from, { serverUrl, projectId }, mycoHome) };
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
  const { leaves, connectTo, left, asked } = standingOf(held, mycoHome);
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
  const after = standingOf(held, mycoHome, projectId), login = readDeploymentMembership(serverUrl, mycoHome);
  if (after.left === 'busy' || login?.memberId !== membership.memberId) return { root, result: 'busy' };
  if (after.left !== 'ready' || !after.asked || (after.connectTo ?? '') !== '' && after.connectTo !== projectId || retirement(route, mycoHome)) return rest();
  const moved = deliverHeld(held, route, { mycoHome, now: now() });
  // It is back in its folder: the join is the ordinary one again.
  if (moved === null) return { root, result: 'busy' };
  // What could not be moved is not rested, so a later pass takes it.
  if (moved === 0) return { root, result: 'silent' };
  // A report the Deployment still lists is withdrawn by the state kept with it.
  if (previous !== null && previous.reportedAt === undefined) forgetAutoJoinState(rootKey, mycoHome);
  const entry = routingEntry(route, mycoHome);
  const sent = entry !== null && await drainEntryBacklog(entry, { mycoHome, fetch: run.fetch, now, machineId: entry.machineId }).then(() => true, (error: unknown) => {
    (run.stderr ?? console.error)(`Myco kept what was held for ${root} to send to ${projectId} later: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  });
  handOver(route, { mycoHome, now, spawn: run.spawn, untried: !sent });
  return { root, result: 'delivered', projectId, moved };
}

/** What a request ends with where the Deployment said nothing of what was asked. */
const NO_ANSWER: ReadonlySet<string> = new Set(['timeout', 'unreachable', 'deferred', 'unauthorized', 'unavailable']);

/** When a repository was last reported, with how many sessions, and whether the Deployment took it. */
interface AwayReport { serverUrl: string; rootKey: string; at: number; sessions: number; listed: boolean }

const reportsFile = (mycoHome: string): string => path.join(autoJoinDir(mycoHome), 'away-reports.json');

function readReports(mycoHome: string): AwayReport[] {
  const file = reportsFile(mycoHome), read = readPrivateJson<{ reports?: AwayReport[] }>(file);
  if (read.ok && Array.isArray(read.value?.reports)) return read.value.reports;
  if (!read.ok && read.reason !== 'missing') reportSkippedPrivateFile('away reports', file, read);
  return [];
}

/** One repository whose sessions wait, wherever its folders were. */
interface AwayRepository { serverUrl: string; rootKey: string; remote: string; sessions: Set<string> }

/** The repositories whose capture waits for a Project, by server and remote: none of a folder its person decided about. */
function awayRepositories(mycoHome: string, now: number): AwayRepository[] {
  const found = new Map<string, AwayRepository>();
  for (const held of listHeldJoins({ mycoHome, now })) {
    if (!held.away || held.sessions.length === 0) continue;
    const { connectTo, left, asked } = standingOf(held, mycoHome);
    if (left !== 'ready' || !asked || (connectTo ?? '') !== '') continue;
    const remote = held.from!.remote!, rootKey = sha256(`remote:${sameName(remote)}`).slice(0, 32), key = `${held.serverUrl} ${rootKey}`;
    const same = found.get(key) ?? { serverUrl: held.serverUrl, rootKey, remote, sessions: new Set<string>() };
    for (const session of held.sessions) same.sessions.add(session);
    found.set(key, same);
  }
  return [...found.values()];
}

/**
 * Keep "Needs you" right about the repositories whose sessions wait here with no Project to go to: each is reported once
 * a day, and when more sessions wait, and withdrawn once nothing waits for it. True where `deadline` left some undone.
 */
export async function reportAway(run: AttemptRun, err: (line: string) => void, deadline: number): Promise<boolean> {
  const { mycoHome, now } = run;
  const before = readReports(mycoHome), waiting = awayRepositories(mycoHome, now());
  const reports = new Map(before.map((report) => [`${report.serverUrl} ${report.rootKey}`, report]));
  const over = before.filter((report) => !waiting.some((one) => one.rootKey === report.rootKey && one.serverUrl === report.serverUrl));
  let more = false;
  for (const { serverUrl, rootKey, listed } of over) {
    if (now() >= deadline) { more = true; break; }
    const opened = listed && readDeploymentMembership(serverUrl, mycoHome) !== null ? await openJoinRequests({ serverUrl }, run) : null;
    const refusal = opened === null ? null : opened.ok ? (await withdrawReport(opened.value, rootKey, 'withdrawn'))?.message ?? null : opened.error.message;
    if (refusal === null) reports.delete(`${serverUrl} ${rootKey}`); else err(`held sessions: ${refusal}`);
  }
  for (const { serverUrl, rootKey, remote, sessions } of waiting) {
    const key = `${serverUrl} ${rootKey}`, last = reports.get(key);
    if (last !== undefined && sessions.size <= last.sessions && now() - last.at < UNCAPTURED_REPORT_INTERVAL_MS) continue;
    if (now() >= deadline) { more = true; break; }
    const membership = readDeploymentMembership(serverUrl, mycoHome);
    if (membership === null) continue;
    const leaves = autoJoinLeavesFor(rootKey, serverUrl, mycoHome);
    if (!leaves.foldersKnown || Object.hasOwn(leaves.dismissedRoots, rootKey)) continue;
    const holder = await projectOf(remote, membership, run);
    // Not known now, or a Project of theirs holds it: the next look sends it.
    if (!holder.ok || holder.value !== null) continue;
    const opened = await openJoinRequests(membership, run);
    if (!opened.ok) continue;
    const told = await opened.value.post(REPORT_UNCAPTURED_PATH, { rootKey, label: remote.split('/').at(-1)!, remote: `https://${remote}`, held: 'held', sessions: sessions.size, reason: 'folder_gone' });
    // Nothing was said of it where no answer came.
    if (!told.ok && (told.error.hold !== undefined || NO_ANSWER.has(told.error.code))) continue;
    reports.set(key, { serverUrl, rootKey, at: now(), sessions: sessions.size, listed: told.ok });
  }
  const after = [...reports.values()];
  if (JSON.stringify(after) !== JSON.stringify(before)) {
    ensureMemberDir(autoJoinDir(mycoHome), mycoHome);
    writePrivateFileAtomic(reportsFile(mycoHome), `${JSON.stringify({ reports: after })}\n`);
  }
  return more;
}
