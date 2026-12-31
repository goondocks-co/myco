import { foundAt, gitFolderId, noteDecision } from '../member/git-folders.js';
import { followMovedRepository } from '../member/moved-repository.js';
import { retirement, routingEntry } from '../member/routing.js';
/**
 * Joining a repository with no connection of its own to the machine's default Deployment (#1547), or saying why it
 * cannot. The member helper's join bucket runs it (`joinPass`): for each repository a hook asked about, and once over
 * every repository a hook met before auto-join existed. `myco member auto-join --root <dir>` (or `--sweep`) runs the
 * same by hand. Each attempt holds the repository's lock (`takeRepositoryLock`).
 *
 * For one repository it:
 * 1. asks the Deployment for this machine's settings first, so a repository just connected from "Needs you", or a
 *    folder just added, counts from this attempt;
 * 2. joins a repository outside the folders the machine captures to the Project that holds its remote, where its person
 *    is in that Project, and creates none; one no such Project holds is reported, at most once a day, for "Needs you",
 *    unless its person is never asked about it;
 * 3. for any other, asks the Deployment which project the repository joins, by its remote, and records the answer;
 * 4. on a join, writes the repository's connection, moves its pending capture into the project's spool and delivers
 *    it, then brings the repository's past sessions as `myco member join` does: at once when run by hand, and a step
 *    at a time in the helper's later passes otherwise.
 *
 * A folder that is gone before its join cannot be connected: what was held for it goes to the Project that holds the
 * remote noted with it (`deliverGone`).
 *
 * A repository left with `myco member leave` is never attempted until "Needs you" connects it again.
 *
 * It writes nothing into the repository: the hooks that start it already resolve this home from the repository.
 */
import { warmProjectContext } from '../member/prefetch.js';
import { MACHINE_UNCAPTURED_REASONS, REPORT_UNCAPTURED_PATH, RESOLVE_PROJECT_PATH, UNCAPTURED_STATE_PATH, isUncapturedReason, type HeldState, REPOSITORY_HELD_CODE } from '@goondocks/myco-shared/member-protocol';
import fs from 'node:fs';
import path from 'node:path';
import { getMachineId } from '../machine-id.js';
import { resolveMycoHome } from '../paths/home.js';
import {
  clearJoinRequest, clearPendingImport, dropJoinRequest, attemptDueAt, JOIN_BUCKET, isLeft, leftForConnection, canConnectOnDashboard, joinStanding, listAutoJoinStates, listJoinRequests, listPendingImports, pendingImportWork, repositorySentTo, markSweepDone, placeRepository, askedAbout, enclosingFolders, settingsMoved, queueImport,
  readAutoJoinState, repositoryAt, requestJoin, sweepDone, takeRepositoryLock,
  autoJoinLeavesFor, awaitingProjectDue, foldersAwaitingProject, markAwaitingAsked, clearLeft, forgetAutoJoinState, forgetUncapturedReport, markLeft, markSessionsReported, needsReportMaintenance, nextAttemptAfter, reportMaintenance, rootKeyFor, rootKeyMatches, rootKeysFor, silentRepository, uncapturedWithdrawal, withRepositoryRecords, type JoinRequest, UNCAPTURED_REPORT_INTERVAL_MS, unreportedSessions, writeAutoJoinState, type AutoJoinState, type FolderAwaitingProject, type Repository,
} from '../member/auto-join.js';
import { connectProject } from '../member/project-gone.js';
import { drainEntryBacklog, handOver } from '../member/backlog.js';
import { earliest, kickHelper, type HelperPass } from '../member/helper.js';
import { CONTENDED_RETRY_MS } from '../member/constants.js';
import { loginOver } from '../member/refresh.js';
import type { ServerHold } from '../member/server-hold.js';
import { defaultMembership } from '../member/default-deployment.js';
import { assertDeploymentTokenPair } from '../member/token-pairing.js';
import { importCompleted, importDeadlineReached, importTerminalReason, runImport } from '../member/import.js';
import { forgetConnectRoot, machineAutoJoinLeaves, seedMachineSettings } from '../member/machine-settings.js';
import { clearMissingMembership, listMissingMemberships } from '../member/no-membership.js';
import { discardPendingForRoot, listHeldJoins, listPending, readHeldEnd, recordJoinEvidence, type HeldJoin, type JoinEvidence } from '../member/pending.js';
import { flushHeldCapture } from '../member/held.js';
import { decidedOtherwise, deliverHeld, heldFromAnother, heldRemote, noteLooked } from '../member/held-remote.js';
import { connectionRoot } from '../member/credential.js';
import { deploymentUrl, listDeploymentMemberships, readDeploymentMembership, readRegistryEntry, readRegistryEntryResult, REGISTRY_VERSION, withRegistryLock, writeRegistryEntry, type DeploymentMembership, type RegistryEntry } from '../member/registry.js';
import { type FetchLike } from '../member/transport.js';
import { openDeploymentRequests, ROUTE_MISSING, type DeploymentOutcome } from './deployment-reader.js';
import { projectHoldingRemote, type HeldProject } from './deployment-projects.js';
import { MEMBER_PROJECTS_LIST_PATH, type MemberCliDeps } from './member.js';
import { reconcileProjectMcp } from './member-repair.js';
import { joinSentences } from '@myco/utils/sentences.js';
import { wakePendingImports } from '@myco/member/auto-join-hook.js';
import { refreshMemberCredential } from '@myco/member/refresh.js';
import { deadlineBudget, unboundedBudget } from '@myco/member/budget.js';
import type { DetachedSpawn } from '@myco/runtime/spawn-detached.js';
import { folderTranscriptDiscovery } from '../symbionts/settings-folders.js';
import { localOriginPath } from '../utils/git.js';
import { canonicalRootIdentity } from '../utils/git-files.js';
import { resolveRepositoryProjectRoot } from '../project-root.js';

async function settleAutoJoin(entry: RegistryEntry, deps: MemberCliDeps & { mycoHome: string; now: () => number }, deliver?: () => Promise<boolean>): Promise<{ moved: number; toolsPending?: true }> {
  let mcpReady: string[] | undefined;
  const moved = await settleConnection(entry, { ...deps, tell: false, onTools: ready => { mcpReady = ready; } });
  const repo = repositoryAt(entry.root, deps.mycoHome);
  const state = { ...readAutoJoinState(repo.rootKey, deps.mycoHome, entry.serverUrl), root: entry.root, rootKey: repo.rootKey,
    label: repo.label, serverUrl: entry.serverUrl, projectId: entry.projectId, outcome: 'joined' as const, attemptAt: deps.now() };
  writeAutoJoinState({ ...state, mcpReady }, deps.mycoHome);
  const untried = await deliver?.() !== true;
  handOver(entry, { mycoHome: deps.mycoHome, now: deps.now, spawn: deps.spawn, untried });
  if (mcpReady === undefined) {
    requestJoin(entry.root, repo.rootKey, entry.serverUrl, deps.mycoHome, deps.now());
    return { moved, toolsPending: true };
  }
  return { moved };
}

async function deliverAutoJoin(entry: RegistryEntry, deps: AttemptRun): Promise<{ moved: number; toolsPending?: true }> {
  return settleAutoJoin(entry, deps, async () => {
    // Session leases keep this drain apart from the project's own helper.
    try {
      await drainEntryBacklog(entry, { mycoHome: deps.mycoHome, fetch: deps.fetch, now: deps.now, machineId: entry.machineId });
      return true;
    } catch (error) {
      (deps.stderr ?? console.error)(`Myco connected ${entry.root}, but capture is still spooled: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  });
}

/** How long one request of a join waits for the Deployment. */
const REQUEST_TIMEOUT_MS = 30_000;

/** What one repository's attempt came to. */
export type AutoJoinResult =
  | { root: string; result: 'joined'; projectId: string; moved: number; imported: number; toolsPending?: true }
  | { root: string; result: 'connected' | 'connected-elsewhere'; toolsPending?: true }
  | { root: string; result: 'delivered'; projectId: string; moved: number }
  | { root: string; result: 'silent' | 'busy' | 'left' | 'binding-unavailable' }
  | { root: string; result: AutoJoinState['outcome']; reason?: string; hold?: ServerHold };

interface AutoJoinArgs { root?: string; sweep: boolean; error?: string }

/** Follow origin once. Only the exact root of a connected repository can supply a binding. */
function connectedOrigin(root: string, mycoHome: string): RegistryEntry | null {
  const origin = localOriginPath(root);
  if (origin === null) return null;
  const repository = resolveRepositoryProjectRoot(origin);
  if (repository === null) return null;
  const identity = canonicalRootIdentity(repository);
  if (identity !== canonicalRootIdentity(origin) || identity === canonicalRootIdentity(root)) return null;
  const binding = readRegistryEntryResult(repository, mycoHome);
  return binding.status === 'present' ? binding.entry : null;
}

function parseArgs(args: readonly string[]): AutoJoinArgs {
  const parsed: AutoJoinArgs = { sweep: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--root') {
      const next = args[++i];
      if (next === undefined || next.startsWith('--')) parsed.error ??= '--root needs a value';
      else parsed.root = next;
    } else if (arg === '--sweep') parsed.sweep = true;
    else parsed.error ??= `unknown option ${arg.split('=')[0]}`;
  }
  if (parsed.root === undefined && !parsed.sweep) parsed.error ??= 'name the repository with --root <dir>, or pass --sweep';
  return parsed;
}

/** How long telling the Deployment what became of a repository waits; a connection never waits on it. */
const STATE_TIMEOUT_MS = 10_000;

/**
 * Settle a repository that is connected, however it came to be: move what its hooks held into the project's spool,
 * mark it joined, and, where the Deployment may still list it, say it is connected. Run by every join, by `myco member
 * join`, and by the next attempt after a join that stopped between writing the connection and moving the capture. How
 * many records moved.
 */
export async function settleConnection(entry: RegistryEntry, opts: { mycoHome: string; now: () => number; fetch?: FetchLike; tell: boolean; explicitJoin?: boolean; packageRoot?: string;
  stderr?: (line: string) => void; onTools?: (ready: string[] | undefined) => void; spawn?: DetachedSpawn }): Promise<number> {
  const rootKey = rootKeyFor(entry.root, opts.mycoHome);
  withRegistryLock(() => {
    const held = readRegistryEntryResult(entry.root, opts.mycoHome);
    if (held.status !== 'present' || held.entry.projectId !== entry.projectId
      || deploymentUrl(held.entry.serverUrl) !== deploymentUrl(entry.serverUrl) || held.entry.token !== entry.token) {
      throw new Error('The repository connection changed before its capture could be settled');
    }
    assertDeploymentTokenPair(entry, opts.mycoHome);
    if (!opts.explicitJoin && isLeft(rootKey, opts.mycoHome)) throw new Error('This repository was left; background connection repair cannot join it again');
    clearLeft(rootKey, opts.mycoHome);
  }, opts.mycoHome);
  dropJoinRequest(rootKey, opts.mycoHome, entry.serverUrl);
  let resumed = false;
  if (opts.explicitJoin) {
    for (const pending of listPendingImports(opts.mycoHome)) {
      if (pending.rootKey === rootKey && pending.projectId === entry.projectId && deploymentUrl(pending.serverUrl) === deploymentUrl(entry.serverUrl) && pending.terminal !== undefined) {
        queueImport({ ...pending, terminal: undefined, retryAt: undefined, attempts: 0, at: opts.now() }, opts.mycoHome);
        resumed = true;
      }
    }
  }
  const moved = flushHeldCapture(entry.root, entry, { mycoHome: opts.mycoHome, now: opts.now() });
  const state = readAutoJoinState(rootKey, opts.mycoHome, entry.serverUrl);
  if (state !== null && state.outcome !== 'joined') writeAutoJoinState({ ...state, outcome: 'joined', reason: undefined, detail: undefined, projectId: entry.projectId, attemptAt: opts.now() }, opts.mycoHome);
  // Only a repository this machine tried to join can be listed for "Needs you"; any other has nothing to forget.
  if (opts.tell && state !== null && state.outcome !== 'joined') {
    const opened = await openDeploymentRequests('registry', { ...opts, requestTimeoutMs: STATE_TIMEOUT_MS }, entry.serverUrl);
    if (opened.ok) await opened.value.post(UNCAPTURED_STATE_PATH, { rootKey, state: 'connected' });
  }
  // The Project's blocks, cached before the repository's first session asks: it is served them whole.
  await warmProjectContext(entry, { mycoHome: opts.mycoHome, fetch: opts.fetch, now: opts.now }).catch(() => 0);
  let mcpReady: string[] | undefined;
  try { mcpReady = reconcileProjectMcp(entry.root, opts.mycoHome, opts); }
  catch (error) {
    (opts.stderr ?? console.error)(joinSentences(`Myco connected ${entry.root}, but its tools could not be published: ${error instanceof Error ? error.message : String(error)}`,
      'Inspect agent configuration with `myco doctor`; run `myco member provision --refresh` after resolving it.'));
  }
  opts.onTools?.(mcpReady);
  if (resumed) wakePendingImports({ mycoHome: opts.mycoHome, now: opts.now(), spawn: opts.spawn });
  return moved;
}

/** Why nothing is decided of a repository until the Deployment says which folders this machine captures. */
const FOLDERS_UNREAD = 'this machine’s capture folders have not been read';

/** What an attempt runs with: `importNow` brings the past sessions in the attempt (by hand); the helper queues them. */
type AttemptRun = MemberCliDeps & { mycoHome: string; now: () => number; importNow: boolean; idle?: true; refreshed?: Set<string>;
  /** The Project holding each remote, asked for once in a pass. */
  holders?: Map<string, DeploymentOutcome<HeldProject | null>> };

/** A helper pass reads one settings snapshot per Deployment, including connections made during backoff. */
async function refreshJoinSettings(membership: DeploymentMembership, run: AttemptRun): Promise<void> {
  if (run.refreshed?.has(membership.serverUrl)) return;
  if (await seedMachineSettings(membership, { mycoHome: run.mycoHome, fetch: run.fetch })) run.refreshed?.add(membership.serverUrl);
}

/** The Project holding `remote` that this person is in, asked for once in a pass; none on a Deployment that cannot say. */
async function projectOf(remote: string, membership: DeploymentMembership, run: AttemptRun): Promise<DeploymentOutcome<HeldProject | null>> {
  const asked = JSON.stringify([membership.serverUrl, membership.memberId, membership.tokenId, remote]);
  const known = run.holders?.get(asked);
  if (known !== undefined) return known;
  const opened = await openDeploymentRequests('registry', { ...run, requestTimeoutMs: REQUEST_TIMEOUT_MS }, membership.serverUrl);
  const answer = opened.ok ? await projectHoldingRemote(opened.value, remote) : opened;
  const holder = !answer.ok && answer.error.code === ROUTE_MISSING ? { ok: true as const, value: null } : answer;
  run.holders?.set(asked, holder);
  return holder;
}

/**
 * Send what was held for a repository whose folder is gone to the Project that holds the remote noted with it. Nothing
 * is connected and no Project is created. It stays held, and rests before it is asked about again, where no Project this
 * person is in holds the remote, and where they keep the folder out, are never asked about it or chose another Project,
 * for the folder or for its repository in the one it was moved to.
 */
async function deliverGone(root: string, membership: DeploymentMembership, run: AttemptRun): Promise<AutoJoinResult> {
  const { mycoHome, now } = run;
  const { serverUrl } = membership;
  const remote = heldRemote(root, serverUrl, mycoHome);
  if (remote === null) return { root, result: 'silent' };
  const rootKey = rootKeyFor(root, mycoHome);
  const rest = (): AutoJoinResult => {
    noteLooked(root, serverUrl, membership.tokenId, { mycoHome, now: now() });
    // It was answered: a failure before that is over. A report the Deployment still lists is withdrawn by its state.
    const state = readAutoJoinState(rootKey, mycoHome, serverUrl);
    if (state?.outcome === 'unreachable' && state.reportedAt === undefined) forgetAutoJoinState(rootKey, mycoHome);
    return { root, result: 'silent' };
  };
  await refreshJoinSettings(membership, run);
  const standing = (projectId?: string) => {
    const leaves = autoJoinLeavesFor(rootKey, serverUrl, mycoHome);
    const connectTo = leaves.connectRoots[rootKey] ?? null;
    return { leaves, connectTo, left: leftForConnection(rootKey, mycoHome, connectTo), asked: askedAbout({ root, rootKey }, leaves, mycoHome) && !decidedOtherwise(root, { serverUrl, projectId }, mycoHome) };
  };
  const { leaves, connectTo, left, asked } = standing();
  if (left === 'busy') return { root, result: 'busy' };
  if (left !== 'ready' || !asked) return rest();
  const holder: DeploymentOutcome<HeldProject | null> = leaves.foldersKnown ? await projectOf(remote, membership, run)
    : { ok: false, error: { code: 'settings_unread', message: FOLDERS_UNREAD } };
  const previous = readAutoJoinState(rootKey, mycoHome, serverUrl);
  if (!holder.ok) {
    const { code, message, hold } = holder.error;
    const repeats = previous?.outcome === 'unreachable' ? (previous.repeats ?? 1) + 1 : 1;
    writeAutoJoinState({ root, rootKey, label: previous?.label ?? path.basename(root), serverUrl, attemptAt: now(), memberId: membership.memberId,
      nextAttemptAt: nextAttemptAfter(now(), repeats), repeats, placement: placeRepository({ root, rootKey }, leaves), connectTo,
      reportedAt: previous?.reportedAt, reportedHeld: previous?.reportedHeld, outcome: 'unreachable', detail: message, hold }, mycoHome);
    if (hold !== undefined) recordJoinEvidence(rootKeysFor(root, mycoHome), serverUrl, 'held', membership, { mycoHome, now: now() });
    return { root, result: 'unreachable', reason: code, ...(hold === undefined ? {} : { hold }) };
  }
  if (holder.value === null) return rest();
  const { projectId } = holder.value, route = { serverUrl, projectId };
  // What they chose for the folder stands over what its remote says, and so does what changed while this asked.
  const after = standing(projectId), login = readDeploymentMembership(serverUrl, mycoHome);
  if (after.left === 'busy' || login?.memberId !== membership.memberId) return { root, result: 'busy' };
  if (after.left !== 'ready' || !after.asked || (after.connectTo ?? '') !== '' && after.connectTo !== projectId || retirement(route, mycoHome)) return rest();
  // Its folder is back: the join is the ordinary one again.
  if (fs.existsSync(root)) return { root, result: 'busy' };
  const moved = deliverHeld(root, remote, route, { mycoHome, now: now() });
  if (moved === 'busy') return { root, result: 'busy' };
  // What could not be read or moved is not rested, so a later pass takes it.
  if (moved === null || moved === 0 && heldRemote(root, serverUrl, mycoHome) !== null) return { root, result: 'silent' };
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

/** Join one repository, or record why it did not. The caller holds the repository's lock. */
async function joinRepository(root: string, membership: DeploymentMembership, deps: AttemptRun): Promise<AutoJoinResult> {
  const { mycoHome, now } = deps;
  assertDeploymentTokenPair(membership, mycoHome);
  const folder = gitFolderId(root);
  if (followMovedRepository(root, mycoHome, now()) === 'busy') return { root, result: 'busy' };
  const binding = readRegistryEntryResult(root, mycoHome, { upgrade: true });
  if (binding.status === 'unavailable') return { root, result: 'binding-unavailable' };
  if (binding.status === 'present') {
    const connected = binding.entry;
    if (deploymentUrl(connected.serverUrl) !== deploymentUrl(membership.serverUrl)) return { root, result: 'connected-elsewhere' };
    if (deps.idle) return { root, result: 'connected' };
    // Connected already: by `myco member join`, or by a join that stopped before moving the held capture.
    const { toolsPending } = await settleAutoJoin(connected, deps);
    return { root, result: 'connected', ...(toolsPending ? { toolsPending } : {}) };
  }
  if (!deps.idle && !fs.existsSync(root)) return deliverGone(root, membership, deps);
  if (silentRepository(root, { mycoHome, env: deps.env })) return { root, result: 'silent' };
  // An idle attempt only follows the connected origin of the repository it was saved for, so that is all it asks git for until there is one.
  const here = deps.idle ? resolveRepositoryProjectRoot(root) : undefined;
  if (here === null || (here !== undefined && canonicalRootIdentity(here) !== canonicalRootIdentity(root))) return { root, result: 'silent' };
  const localOrigin = here === undefined ? undefined : connectedOrigin(here, mycoHome);
  if (localOrigin === null) return { root, result: 'silent' };
  const repo: Repository = repositoryAt(root, mycoHome);
  const previous = readAutoJoinState(repo.rootKey, mycoHome, membership.serverUrl);

  await refreshJoinSettings(membership, deps);
  const leaves = autoJoinLeavesFor(repo.rootKey, membership.serverUrl, mycoHome);
  const connectTo = Object.prototype.hasOwnProperty.call(leaves.connectRoots, repo.rootKey) ? leaves.connectRoots[repo.rootKey]! : null;
  const candidate = connectTo === null ? localOrigin ?? connectedOrigin(repo.root, mycoHome) : null;
  const asked = askedAbout(repo, leaves, mycoHome);
  const placement = placeRepository(repo, leaves, { origin: candidate === null ? undefined : { asked } });
  const origin = placement === 'connected' ? candidate : null;
  // Ordinary leave markers accept a new dashboard connection; logout markers require an explicit local join.
  const left = leftForConnection(repo.rootKey, mycoHome, connectTo);
  if (left !== 'ready') return { root, result: left };
  const opened = await openDeploymentRequests('registry', { ...deps, requestTimeoutMs: REQUEST_TIMEOUT_MS }, membership.serverUrl);
  if (!opened.ok) return { root, result: 'unreachable', reason: opened.error.code };
  const client = opened.value;
  // What this machine holds of the repository's capture now, and the sessions that met it after its last report: the
  // machine is the authority on both, and says them every time.
  const held: HeldState = readHeldEnd(repo.rootKey, mycoHome, membership.serverUrl)?.held ?? 'held';
  const sessions = unreportedSessions(repo.rootKey, mycoHome, membership.serverUrl, membership);
  // The remote leaves as its canonical name, credentials and port already gone, in a form every Deployment reads.
  const named = { rootKey: repo.rootKey, label: repo.label, ...(repo.remote === null ? {} : { remote: `https://${repo.remote}` }), held, sessions,
    ...(asked ? { folders: enclosingFolders(repo.root, leaves.autoJoinRoots, mycoHome) } : { asked: false }) };

  const acknowledged = previous?.asked === false ? previous.quietAt : undefined;

  /**
   * Record a miss, backing the next attempt off while the same miss repeats under the same settings: twice the wait
   * each time, to the cap. A new reason, or settings that place the repository elsewhere, start the wait over.
   */
  const recordMiss = (state: Pick<AutoJoinState, 'outcome' | 'reason' | 'detail' | 'hold'> & { reportedAt?: number; reportedHeld?: HeldState; quietAt?: number }, answered: boolean): void => {
    const same = previous !== null && previous.outcome === state.outcome && previous.reason === state.reason
      && !settingsMoved(previous, { placement, connectTo, asked });
    const repeats = same ? (previous!.repeats ?? 1) + 1 : 1;
    writeAutoJoinState({
      root: repo.root, rootKey: repo.rootKey, label: repo.label, serverUrl: membership.serverUrl, attemptAt: now(), memberId: membership.memberId,
      nextAttemptAt: nextAttemptAfter(now(), repeats), repeats, placement, connectTo, quietOrigin: candidate !== null && placement !== 'connected' ? true : undefined,
      reportedAt: previous?.reportedAt, reportedHeld: previous?.reportedHeld,
      // Asked about or not, and, where not, since when the Deployment knows.
      ...(asked ? {} : { asked, quietAt: acknowledged }), ...state,
    }, mycoHome);
    const evidence: JoinEvidence | undefined = state.hold !== undefined ? 'held' : answered ? 'answered' : undefined;
    if (evidence !== undefined) recordJoinEvidence(rootKeysFor(repo.root, mycoHome), membership.serverUrl, evidence, membership, { mycoHome, now: now() });
  };

  if (placement === 'outside_folders' && !leaves.foldersKnown) {
    // Which folders it lies outside is unknown until the Deployment says, so nothing is reported of it.
    recordMiss({ outcome: 'unreachable', detail: FOLDERS_UNREAD }, false);
    return { root, result: 'unreachable', reason: FOLDERS_UNREAD };
  }
  // Outside the folders, a repository joins only a Project that is there already: they say where a new one is made without
  // asking. With capture held from another repository that was in this folder, its person says where it goes.
  const holder = placement === 'outside_folders' && asked && repo.remote !== null && !heldFromAnother(repo.root, membership.serverUrl, repo.remote, mycoHome)
    ? await projectOf(repo.remote, membership, deps) : null;
  if (holder?.ok === false) {
    recordMiss({ outcome: 'unreachable', detail: holder.error.message, hold: holder.error.hold }, false);
    return { root, result: 'unreachable', reason: holder.error.code, ...(holder.error.hold === undefined ? {} : { hold: holder.error.hold }) };
  }
  const known = holder?.value ?? null;
  if (placement === 'outside_folders' && !asked) {
    // Never asked about: the Deployment forgets any report of it once it takes that, and nothing more is said.
    const refusal = acknowledged !== undefined ? null : await withdrawReport(client, repo.rootKey, 'quiet');
    recordMiss({ outcome: 'outside_folders', reason: 'outside_folders',
      ...(acknowledged !== undefined ? {} : refusal === null ? { quietAt: now() } : { detail: refusal.message, hold: refusal.hold }) }, refusal === null);
    return { root, result: 'outside_folders', ...(refusal === null ? {} : { reason: refusal.message, ...(refusal.hold === undefined ? {} : { hold: refusal.hold }) }) };
  }
  if (placement === 'outside_folders' && known === null) {
    // Reported once a day, and whenever there is something new to say: sessions that met it, a change in its hold, or that it is asked about again.
    const due = previous?.reportedAt === undefined || previous.asked === false || now() - previous.reportedAt >= UNCAPTURED_REPORT_INTERVAL_MS
      || sessions > 0 || previous.reportedHeld !== held || previous.hold !== undefined;
    const reported = due ? await client.post(REPORT_UNCAPTURED_PATH, { ...named, reason: MACHINE_UNCAPTURED_REASONS[0] }) : null;
    if (reported?.ok === true) markSessionsReported(repo.rootKey, sessions, mycoHome, membership.serverUrl, membership);
    const hold = reported?.ok === false ? reported.error.hold : undefined;
    recordMiss({
      outcome: 'outside_folders', reason: 'outside_folders', hold,
      ...(reported?.ok === true ? { reportedAt: now(), reportedHeld: held } : {}),
    }, reported === null || reported.ok);
    return { root, result: 'outside_folders', ...(hold === undefined ? {} : { hold }) };
  }

  const answer = origin === null ? await client.post(RESOLVE_PROJECT_PATH, { ...named, rootKey: leaves.connectionRootKey ?? repo.rootKey, ...(known === null ? {} : { projectId: known.projectId }) }) : null;
  if (answer?.ok === false) {
    const reason = isUncapturedReason(answer.error.code) ? answer.error.code : undefined;
    // An answer naming why is the Deployment's decision, and recorded it with the sessions. Told its Project is another's,
    // the person hears it here and the Deployment records nothing. Anything else is a Deployment not reached. All are
    // tried again later, and what is held stays held.
    const elsewhere = answer.error.code === REPOSITORY_HELD_CODE;
    if (reason !== undefined) markSessionsReported(repo.rootKey, sessions, mycoHome, membership.serverUrl, membership);
    recordMiss(reason !== undefined
      ? { outcome: 'missed', reason, detail: answer.error.message, ...(asked ? { reportedAt: now(), reportedHeld: held } : { quietAt: now() }) }
      : { outcome: elsewhere ? 'missed' : 'unreachable', detail: answer.error.message, hold: answer.error.hold, ...(elsewhere ? { heldElsewhere: true as const } : {}) }, reason !== undefined || elsewhere);
    return { root, result: reason !== undefined || elsewhere ? 'missed' : 'unreachable', reason: reason ?? answer.error.code, ...(answer.error.hold === undefined ? {} : { hold: answer.error.hold }) };
  }
  const projectId = origin?.projectId ?? String(answer?.value.projectId);
  const serverUrl = origin?.serverUrl ?? membership.serverUrl;

  // A connection written while this asked (`myco member join`, another attempt) is the one that stands.
  const committed = withRegistryLock(() => {
    // Another repository is here now: the answer is not about it.
    if (gitFolderId(root) !== folder) return { status: 'moved' as const };
    const held = readRegistryEntryResult(root, mycoHome);
    if (held.status !== 'missing') return held;
    if (isLeft(repo.rootKey, mycoHome) || retirement({ projectId, serverUrl }, mycoHome)) return { status: 'left' as const };
    if (known !== null) {
      // What its person chose for it while this asked stands over what its remote says.
      const current = autoJoinLeavesFor(repo.rootKey, membership.serverUrl, mycoHome);
      if ((current.connectRoots[repo.rootKey] ?? null) !== connectTo || !askedAbout(repo, current, mycoHome)) return { status: 'unavailable' as const };
    }
    if (origin !== null) {
      const source = readRegistryEntryResult(origin.root, mycoHome);
      if (source.status !== 'present' || source.entry.projectId !== projectId || source.entry.serverUrl !== serverUrl) return { status: 'unavailable' as const };
      const current = autoJoinLeavesFor(repo.rootKey, membership.serverUrl, mycoHome);
      if (current.connectionRootKey !== null || placeRepository(repo, current, { origin: { asked: askedAbout(repo, current, mycoHome) } }) !== 'connected') {
        return { status: 'unavailable' as const };
      }
    }
    const currentMembership = readDeploymentMembership(serverUrl, mycoHome);
    if (currentMembership === null) return { status: 'unavailable' as const };
    const written: RegistryEntry = {
      ...currentMembership, version: REGISTRY_VERSION, projectId, serverUrl, root,
      machineId: currentMembership.machineId ?? getMachineId(), joinedAt: now(), updatedAt: now(),
    };
    if (origin !== null && previous !== null) writeAutoJoinState({ ...previous, originReportPending: true }, mycoHome);
    writeRegistryEntry(written, { mycoHome, locked: true });
    return { status: 'written' as const, entry: written };
  }, mycoHome);
  if (committed.status === 'moved') return { root, result: 'busy' };
  if (committed.status === 'left') return { root, result: 'left' };
  if (committed.status === 'unavailable') return { root, result: 'binding-unavailable' };
  if (committed.status === 'present') {
    if (deploymentUrl(committed.entry.serverUrl) !== deploymentUrl(membership.serverUrl)) return { root, result: 'connected-elsewhere' };
    const { toolsPending } = await settleAutoJoin(committed.entry, deps);
    return { root, result: 'connected', ...(toolsPending ? { toolsPending } : {}) };
  }
  const entry = committed.entry;
  clearMissingMembership(root, mycoHome);
  const sameDeployment = deploymentUrl(serverUrl) === deploymentUrl(membership.serverUrl);
  const originReportPending = origin !== null && previous !== null && sameDeployment ? true : undefined;
  markSessionsReported(repo.rootKey, sessions, mycoHome, membership.serverUrl, membership);
  writeAutoJoinState({ root: repo.root, rootKey: repo.rootKey, label: repo.label, serverUrl, attemptAt: now(), outcome: 'joined', projectId, placement, connectTo, originReportPending }, mycoHome);

  const { moved, toolsPending } = await deliverAutoJoin(entry, deps);
  if (origin !== null && previous !== null) {
    const refusal = await withdrawReport(client, previous.rootKey, 'withdrawn');
    if (refusal !== null) {
      (deps.stderr ?? console.error)(`[myco] auto-join ${repo.root}: ${refusal.message}`);
    } else {
      if (sameDeployment) clearOriginReport(repo.rootKey, mycoHome, serverUrl);
      if (!sameDeployment || previous.rootKey !== repo.rootKey) forgetUncapturedReport(previous, mycoHome);
    }
  }
  // The past sessions come last, once the connection is settled: the helper brings them a step at a time in later
  // passes, so one repository's history never holds another's first join.
  if (!deps.importNow) {
    queueImport({ root, rootKey: repo.rootKey, projectId, serverUrl, at: now() }, mycoHome);
    return { root, result: 'joined', projectId, moved, imported: 0, ...(toolsPending ? { toolsPending } : {}) };
  }
  const pending = { root, rootKey: repo.rootKey, projectId, serverUrl, at: now() };
  queueImport(pending, mycoHome);
  const report = await bringHistory(pending, { ...deps, mycoHome, now });

  return { root, result: 'joined', projectId, moved, imported: importedBy(report), ...(toolsPending ? { toolsPending } : {}) };
}

async function bringHistory(pending: import('../member/auto-join.js').PendingImport, deps: AttemptRun, deadline?: number): Promise<Awaited<ReturnType<typeof runImport>> | null> {
  const { mycoHome, now } = deps;
  const err = (line: string) => process.stderr.write(`[myco] helper: ${line}\n`);
  let report: Awaited<ReturnType<typeof runImport>> | null = null;
  let reason: string | null = null;
  try {
    const renewed = await refreshMemberCredential(pending.root, { mycoHome, fetch: deps.fetch, now,
      budget: deadline === undefined ? unboundedBudget() : deadlineBudget(deadline) });
    const entry = renewed.entry;
    if (entry === null) throw new Error('The history import membership is unavailable');
    if (renewed.status === 'busy' || renewed.status === 'retry' || renewed.status === 'protocol') throw new Error(`history credential renewal ${renewed.status}`);
    if (renewed.status === 'unauthorized' || renewed.status === 'terminal' || renewed.status === 'lineage-expired') reason = renewed.status;
    else {
      report = await runImport({ project: pending.projectId, serverUrl: pending.serverUrl, until: deadline }, {
        fetch: deps.fetch, now, cwd: pending.root, mycoHome,
        machineId: entry.machineId, progress: err, discovery: folderTranscriptDiscovery,
      });
    }
  } catch (error) { err(`auto-join ${pending.root}: history import failed: ${error instanceof Error ? error.message : String(error)}`); }
  if (report !== null && importCompleted(report)) {
    clearPendingImport(pending.rootKey, mycoHome, pending);
    err(`auto-join ${pending.root}: imported ${importedBy(report)} past session(s)`);
  } else {
    reason ??= report === null ? null : importTerminalReason(report);
    const attempts = (pending.attempts ?? 0) + (report !== null && importDeadlineReached(report) ? 0 : 1);
    if (retirement(pending, mycoHome)) return report;
    queueImport({ ...pending, attempts, retryAt: report !== null && importDeadlineReached(report) ? undefined : nextAttemptAfter(now(), attempts),
      ...(reason === null ? {} : { terminal: { at: now(), reason } }) }, mycoHome);
    if (report !== null || reason !== null) err(`auto-join ${pending.root}: history import incomplete: ${reason ?? report?.stoppedBy ?? report?.projects.map(p => p.endedBy).filter(Boolean).join(', ')}; ${reason === null ? 'will retry' : 'held for review; run myco member join here after resolving the refusal'}`);
  }
  return report;
}

const importedBy = (report: Awaited<ReturnType<typeof runImport>> | null): number =>
  report?.projects.reduce((n, p) => n + p.agents.reduce((m, a) => m + a.imported, 0), 0) ?? 0;

/**
 * The repositories a hook met before auto-join, for the sweep: on disk still, not connected, not left, and not yet
 * tried (a repository tried since is the hooks' to ask for).
 */
function sweepCandidates(mycoHome: string): string[] {
  return listMissingMemberships(mycoHome)
    .map((record) => record.root);
}

/** A failed repository retains its work while independent repositories continue. */
async function isolateRepository<T>(root: string, err: (line: string) => void, work: () => Promise<T>): Promise<T | undefined> {
  try { return await work(); }
  catch (error) { err(`auto-join ${root}: ${error instanceof Error ? error.message : String(error)}; work retained`); }
}

/**
 * Tell the Deployment to forget the report. A refusal leaves the report eligible for retry.
 */
async function withdrawReport(client: { post: (path: string, body: Record<string, unknown>) => Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; error: { message: string; hold?: ServerHold } }> }, rootKey: string, state: 'quiet' | 'withdrawn'): Promise<{ message: string; hold?: ServerHold } | null> {
  const told = await client.post(UNCAPTURED_STATE_PATH, { rootKey, state });
  if (!told.ok) return { message: `the Deployment did not forget its report: ${told.error.message}`, hold: told.error.hold };
  return told.value.persisted === true ? null : { message: `the Deployment did not forget its report: ${String(told.value.reason ?? told.value.code ?? 'acknowledgment missing')}` };
}

function clearOriginReport(rootKey: string, mycoHome: string, serverUrl: string): void {
  const state = readAutoJoinState(rootKey, mycoHome, serverUrl);
  if (state?.originReportPending) writeAutoJoinState({ ...state, originReportPending: undefined }, mycoHome);
}

/** Maximum uncaptured records reconsidered per join pass. */
const REPORT_MAINTENANCE_LIMIT = 32;

/**
 * Withdraw stale reports and retry clones of connected origins without waiting for another hook in those folders.
 */
async function maintainUncapturedReports(run: AttemptRun, err: (line: string) => void, deadline: number): Promise<boolean> {
  const { mycoHome } = run;
  const { states, checked } = reportMaintenance(mycoHome);
  let last: AutoJoinState | undefined;
  try {
    for (const candidate of states.slice(0, REPORT_MAINTENANCE_LIMIT)) {
      if (run.now() >= deadline) return true;
      last = candidate;
      await isolateRepository(candidate.root, err, async () => {
        const membership = readDeploymentMembership(candidate.serverUrl, mycoHome);
        if (membership === null) return;
        const exists = fs.existsSync(candidate.root);
        if (exists && !rootKeyMatches(candidate.rootKey, candidate.root, mycoHome)) return;
        const key = exists ? rootKeyFor(candidate.root, mycoHome) : candidate.rootKey;
        const lock = takeRepositoryLock(key, mycoHome);
        if (lock === null) return;
        try {
          const state = readAutoJoinState(candidate.rootKey, mycoHome, candidate.serverUrl);
          if (state === null || !needsReportMaintenance(state)) return;
          const withdrawal = uncapturedWithdrawal(state, mycoHome);
          if (withdrawal === null) {
            if (state.outcome !== 'joined' && exists && state.root === candidate.root) await joinRepository(state.root, membership, { ...run, idle: true });
            return;
          }
          // It was never told of, and says when what is held is tried again.
          if (!exists && state.reportedAt === undefined && heldRemote(state.root, state.serverUrl, mycoHome) !== null) return;
          if (exists && state.originReportPending) {
            const binding = readRegistryEntryResult(state.root, mycoHome);
            if (binding.status === 'present') await deliverAutoJoin(binding.entry, run);
          }
          const opened = await openDeploymentRequests('registry', { fetch: run.fetch, mycoHome, requestTimeoutMs: REQUEST_TIMEOUT_MS }, membership.serverUrl);
          const current = readAutoJoinState(candidate.rootKey, mycoHome, candidate.serverUrl);
          if (current === null || current.root !== state.root || uncapturedWithdrawal(current, mycoHome) !== withdrawal) return;
          const refusal = opened.ok ? (await withdrawReport(opened.value, current.rootKey, withdrawal))?.message ?? null : opened.error.message;
          if (withdrawal === 'withdrawn') {
            if (refusal === null) {
              if (current.outcome === 'joined') clearOriginReport(current.rootKey, mycoHome, current.serverUrl);
              else forgetUncapturedReport(current, mycoHome);
            }
          } else {
            // A miss keeps the Deployment's own words for why; a repository outside the folders has only this to say.
            writeAutoJoinState({ ...current, asked: false, ...(current.outcome === 'outside_folders' ? { detail: refusal ?? undefined } : {}), ...(refusal === null ? { quietAt: run.now() } : {}) }, mycoHome);
          }
          if (refusal !== null) err(`auto-join ${state.root}: ${refusal}`);
        } finally { lock.release(); }
      });
    }
    return false;
  } finally {
    if (last !== undefined) checked(last);
  }
}

/**
 * Ask each Deployment which Projects this person is in, and connect again each folder whose own Project is among them,
 * delivering what it held. Sessions from the time it was disconnected are not imported.
 */
async function reconnectAwaiting(run: AttemptRun, err: (line: string) => void): Promise<void> {
  const { mycoHome } = run;
  markAwaitingAsked(mycoHome, run.now());
  const awaiting = foldersAwaitingProject(mycoHome);
  for (const serverUrl of new Set(awaiting.map(folder => folder.serverUrl))) {
    await isolateRepository(serverUrl, err, async () => {
      if (readDeploymentMembership(serverUrl, mycoHome) === null) return;
      const opened = await openDeploymentRequests('registry', { fetch: run.fetch, mycoHome, requestTimeoutMs: REQUEST_TIMEOUT_MS }, serverUrl);
      const listed = opened.ok ? await opened.value.post(MEMBER_PROJECTS_LIST_PATH, {}) : opened;
      if (!listed.ok) return;
      const mine = new Set((Array.isArray(listed.value.projects) ? listed.value.projects as { projectId?: unknown }[] : []).map(project => project.projectId));
      for (const folder of awaiting) {
        if (folder.serverUrl === serverUrl && mine.has(folder.projectId) && fs.existsSync(folder.root)) await isolateRepository(folder.root, err, () => reconnectFolder(folder, run, err));
      }
    });
  }
}

async function reconnectFolder(folder: FolderAwaitingProject, run: AttemptRun, err: (line: string) => void): Promise<void> {
  const { mycoHome, now } = run;
  const lock = takeRepositoryLock(rootKeyFor(folder.root, mycoHome), mycoHome);
  if (lock === null) return;
  try {
    const entry = withRegistryLock(() => {
      const awaits = foldersAwaitingProject(mycoHome).some(mark => mark.key === folder.key && mark.projectId === folder.projectId && mark.serverUrl === folder.serverUrl);
      const membership = readDeploymentMembership(folder.serverUrl, mycoHome);
      if (!awaits || membership === null || readRegistryEntryResult(folder.root, mycoHome).status !== 'missing'
        || foundAt(folder.root, mycoHome) === 'other') return null;
      const written: RegistryEntry = { ...membership, version: REGISTRY_VERSION, projectId: folder.projectId, serverUrl: folder.serverUrl, root: folder.root,
        machineId: membership.machineId ?? getMachineId(), joinedAt: now(), updatedAt: now() };
      connectProject(written, { mycoHome, locked: true });
      return written;
    }, mycoHome);
    if (entry === null) return;
    await deliverAutoJoin(entry, run);
    err(`${folder.root}: connected again to ${folder.projectId}`);
  } finally { lock.release(); }
}

/** The hold an attempt met, where it met one. */
const holdOf = (result: AutoJoinResult): ServerHold | undefined => ('hold' in result ? result.hold : undefined);

/**
 * One attempt at `root`, holding its lock: busy where another attempt holds it. What was asked stands while the attempt
 * leaves something to do again: the Deployment could not answer, the connections could not be read, or the tools wait.
 */
async function attempt(root: string, membership: DeploymentMembership, run: AttemptRun, request?: JoinRequest): Promise<AutoJoinResult> {
  const { mycoHome, now } = run;
  const rootKey = rootKeyFor(root, mycoHome);
  const lock = takeRepositoryLock(rootKey, mycoHome);
  if (lock === null) return { root, result: 'busy' };
  try {
    const result = await joinRepository(root, membership, run);
    if (holdOf(result) !== undefined) {
      if (request === undefined) requestJoin(root, rootKey, membership.serverUrl, mycoHome, now());
    } else if (result.result !== 'binding-unavailable' && !('toolsPending' in result && result.toolsPending)) {
      if (request === undefined) dropJoinRequest(rootKey, mycoHome, membership.serverUrl);
      else clearJoinRequest(request, mycoHome);
    }
    return result;
  } finally { lock.release(); }
}

/**
 * The sweep over repositories a hook met before auto-join, once per machine: marked done once every candidate has had
 * its attempt. Stopped at `deadline`, it is not done, and the next pass carries on with the candidates left.
 */
async function sweep(membership: DeploymentMembership, run: AttemptRun, err: (line: string) => void, deadline?: number): Promise<{ results: AutoJoinResult[]; done: boolean }> {
  const results: AutoJoinResult[] = [];
  for (const root of sweepCandidates(run.mycoHome)) {
    if (deadline !== undefined && run.now() >= deadline) return { results, done: false };
    await isolateRepository(root, err, async () => {
      if (!fs.existsSync(root) || readRegistryEntry(root, run.mycoHome) !== null) return;
      const key = rootKeyFor(root, run.mycoHome);
      if (isLeft(key, run.mycoHome) || readAutoJoinState(key, run.mycoHome, membership.serverUrl) !== null) return;
      results.push(await attempt(root, membership, run));
    });
  }
  markSweepDone(run.mycoHome, run.now());
  return { results, done: true };
}

/** A repository a pass may try: one a hook asked about, one whose held capture no answer has decided on, or both. */
type WaitingJoin = JoinRequest & { serverUrl: string; request?: JoinRequest; held?: HeldJoin };

const joinKey = (join: { rootKey: string; serverUrl: string }): string => `${deploymentUrl(join.serverUrl)} ${join.rootKey}`;

/** Every join still to answer, oldest first: asked for by a hook, or by the capture held for it alone. */
function waitingJoins(mycoHome: string, now: number): WaitingJoin[] {
  const held = new Map(listHeldJoins({ mycoHome, now }).map((join) => [joinKey(join), join]));
  const waiting: WaitingJoin[] = listJoinRequests(mycoHome).flatMap((request) => {
    if (request.serverUrl === undefined) return [];
    const join = { ...request, serverUrl: request.serverUrl };
    const capture = held.get(joinKey(join));
    held.delete(joinKey(join));
    return [{ ...join, request, held: capture }];
  });
  for (const capture of held.values()) waiting.push({ root: capture.root, rootKey: capture.rootKey, serverUrl: capture.serverUrl, at: capture.at, held: capture });
  return waiting.sort((a, b) => a.at - b.at);
}

/** Try one waiting join as `login` where it is due: whether the Deployment was asked, another process has it (`busy`), it is not this pass's to make (`left`), or nothing could ask. */
async function tryWaiting(join: WaitingJoin, login: DeploymentMembership | null, run: AttemptRun, err: (line: string) => void): Promise<'asked' | 'busy' | 'left' | 'unasked'> {
  const { mycoHome, now } = run;
  if (login === null || (join.request === undefined && join.held?.before === true)) return 'unasked';
  if (join.request === undefined && join.held?.gone === true && join.held.unasked) return 'left';
  const connected = readRegistryEntryResult(join.root, mycoHome);
  // Capture left behind in a connected repository is its project's to move, on that project's Deployment. That of one that was there before is nobody's to ask about.
  if (join.request === undefined && connected.status === 'present') return join.held?.connected !== false && deploymentUrl(connected.entry.serverUrl) === deploymentUrl(join.serverUrl) ? 'left' : 'unasked';
  const current = () => joinStanding(join.root, join.rootKey, login.serverUrl, mycoHome, now());
  let { standing, state } = current();
  if (join.request && standing === 'waiting' && canConnectOnDashboard(state)) {
    await refreshJoinSettings(login, run);
    ({ standing, state } = current());
  }
  // What was answered while the folder was there does not hold up what its remote can still tell.
  if (standing === 'waiting' && join.held?.gone === true && state?.outcome !== 'unreachable') standing = 'due';
  if (standing === 'busy') return 'busy';
  if (standing === 'left' || (standing !== 'due' && connected.status !== 'present')) {
    // One the Deployment could not answer stands until it does.
    if (join.request !== undefined && (standing === 'left' || state?.hold === undefined)) clearJoinRequest(join.request, mycoHome);
    return standing === 'left' ? 'unasked' : 'asked';
  }
  const result = await attempt(join.root, login, run, join.request);
  err(`auto-join ${join.root}: ${result.result}${'projectId' in result ? ` ${result.projectId}` : ''}`);
  if (result.result === 'busy') return 'busy';
  const unasked = result.result === 'silent' || result.result === 'left' || result.result === 'binding-unavailable' || result.result === 'connected-elsewhere'
    || (result.result === 'unreachable' && holdOf(result) === undefined);
  return unasked ? 'unasked' : 'asked';
}

/**
 * The member helper's join pass (`JOIN_BUCKET`), each step stopping at `deadline` and leaving the rest for the pass,
 * or the successor, after it:
 * 1. each repository still waiting on its join, oldest first; busy or
 *    unavailable bindings keep their request, and left or no-longer-due repositories are dropped;
 * 2. the folders disconnected because their Project no longer answered this person, when one is due a new question;
 * 3. the past sessions of each repository joined, a step at a time;
 * 4. uncaptured reports, a bounded few;
 * 5. the sweep, once per machine.
 */
export function joinPass(mycoHome: string, deps: { fetch?: FetchLike; now?: () => number; spawn?: DetachedSpawn } = {}): HelperPass {
  const now = deps.now ?? Date.now;
  const err = (line: string) => process.stderr.write(`[myco] helper: ${line}\n`);
  return (deadline) => withRepositoryRecords(mycoHome, async () => {
    const membership = defaultMembership(mycoHome);
    const run: AttemptRun = { fetch: deps.fetch, mycoHome, now, importNow: false, spawn: deps.spawn, refreshed: new Set(), holders: new Map() };
    const untried = new Set<string>(), busy = new Map<string, number>();
    for (const join of waitingJoins(mycoHome, now())) {
      if (now() >= deadline) return { more: true };
      const login = readDeploymentMembership(join.serverUrl, mycoHome);
      const tried = await isolateRepository(join.root, err, () => tryWaiting(join, login, run, err)) ?? 'unasked';
      if (tried === 'busy') busy.set(joinKey(join), now() + CONTENDED_RETRY_MS);
      else if (tried !== 'asked') untried.add(joinKey(join));
      if (tried === 'unasked') recordJoinEvidence([join.rootKey], join.serverUrl, 'unasked', login, { mycoHome, now: now() });
    }
    if (awaitingProjectDue(mycoHome, now())) {
      if (now() >= deadline) return { more: true };
      await reconnectAwaiting(run, err);
    }
    for (const { pending, entry } of pendingImportWork(mycoHome)) {
      if (now() >= deadline) return { more: true };
      const remaining = await isolateRepository(pending.root, err, async () => {
        // Left, or connected elsewhere since: its history is not this join's to bring.
        if (entry === null || entry.projectId !== pending.projectId || deploymentUrl(entry.serverUrl) !== deploymentUrl(pending.serverUrl)) {
          clearPendingImport(pending.rootKey, mycoHome, pending);
          return;
        }
        if (pending.terminal !== undefined || (pending.retryAt !== undefined && now() < pending.retryAt)) return;
        const report = await bringHistory(pending, run, deadline);
        return report !== null && importDeadlineReached(report);
      });
      if (remaining) return { more: true };
    }

    if (await maintainUncapturedReports(run, err, deadline)) return { more: true };
    if (membership !== null && !sweepDone(mycoHome) && !(await sweep(membership, run, err, deadline)).done) return { more: true };
    const nextLook = () => earliest(...waitingJoins(mycoHome, now()).filter((join) => !untried.has(joinKey(join))).map((join) => {
      const free = busy.get(joinKey(join));
      return free === undefined ? joinLook(join, mycoHome, now()) : loginUsable(join, mycoHome, now()) ? free : undefined;
    }));
    return { nextLook, settled: () => nextLook() === undefined };
  });
}

/** Whether the machine is signed in where a join waits, with a login that is not over. */
function loginUsable(join: WaitingJoin, mycoHome: string, now: number): boolean {
  const login = readDeploymentMembership(join.serverUrl, mycoHome);
  return login !== null && !loginOver(login, now);
}

/** When a waiting join is tried again with no hook to ask for it; undefined unless trying again can bring the answer it lacks. */
function joinLook(join: WaitingJoin, mycoHome: string, now: number): number | undefined {
  if (!loginUsable(join, mycoHome, now) || join.held?.unasked === true || readRegistryEntryResult(join.root, mycoHome).status !== 'missing') return undefined;
  const state = readAutoJoinState(join.rootKey, mycoHome, join.serverUrl);
  if (state === null) return now;
  return state.hold !== undefined || state.outcome === 'unreachable' ? attemptDueAt(state, now) : undefined;
}

/** Leave what an attempt by hand could not get an answer for to the join helper, which waits out the hold. */
function waitOut(results: AutoJoinResult[], run: AttemptRun): AutoJoinResult[] {
  if (results.some((result) => holdOf(result) !== undefined)) kickHelper({ projectId: JOIN_BUCKET, mycoHome: run.mycoHome, spawn: run.spawn, now: run.now });
  return results;
}

export async function runAutoJoin(args: readonly string[], deps: MemberCliDeps = {}): Promise<AutoJoinResult[]> {
  const err = deps.stderr ?? ((l) => process.stderr.write(`${l}\n`));
  const parsed = parseArgs(args);
  if (parsed.error !== undefined) { err(`myco member auto-join: ${parsed.error}`); process.exitCode = 2; return []; }
  const mycoHome = deps.mycoHome ?? resolveMycoHome({ cwd: parsed.root ?? deps.cwd });
  const now = deps.now ?? Date.now;
  const membership = defaultMembership(mycoHome);
  if (membership === null) return [];
  const run: AttemptRun = { ...deps, mycoHome, now, importNow: true };
  if (!parsed.sweep) {
    const root = connectionRoot(path.resolve(parsed.root!), mycoHome);
    return waitOut([await attempt(root, membership, run)], run);
  }
  return waitOut((await sweep(membership, run, err)).results, run);
}

function forgetRepositoryAutoJoin(root: string, keys: readonly string[], servers: readonly string[], mycoHome: string, absentIdentity?: string): void {
  for (const key of keys) {
    dropJoinRequest(key, mycoHome);
    clearPendingImport(key, mycoHome);
  }
  discardPendingForRoot(root, mycoHome, absentIdentity === undefined ? undefined : { identity: absentIdentity, keys });
  for (const key of keys) forgetAutoJoinState(key, mycoHome);
  for (const server of servers) for (const key of keys) forgetConnectRoot(server, key, mycoHome);
}

/** Forget the local state of an absent repository so a new checkout can connect. */
export function forgetAbsentRepository(root: string, identity: string, keys: readonly string[], servers: readonly string[], mycoHome: string): void {
  forgetRepositoryAutoJoin(root, keys, servers, mycoHome, identity);
  for (const key of keys) clearLeft(key, mycoHome);
  // The folder may be gone because it was moved: the repository was left all the same.
  noteDecision(root, { left: {}, serverUrl: servers[0] }, mycoHome);
}

interface RepositoryReportOptions {
  mycoHome: string;
  now: number;
  fetch?: FetchLike;
}

/** Tell one Deployment to forget the repository's saved connections and uncaptured reports. */
export async function reportRepositoryLeft(serverUrl: string, keys: readonly string[], opts: RepositoryReportOptions,
  membershipSnapshot?: { serverUrl: string; token: string }): Promise<void> {
  const opened = await openDeploymentRequests('registry', { ...opts, membershipSnapshot, now: () => opts.now, requestTimeoutMs: STATE_TIMEOUT_MS }, serverUrl);
  if (!opened.ok) throw new Error(opened.error.message);
  const reports = await Promise.allSettled(keys.map(async rootKey => {
    const result = await opened.value.post(UNCAPTURED_STATE_PATH, { rootKey, state: 'left' }, { acceptUnchanged: true });
    if (!result.ok) throw new Error(result.error.message);
  }));
  const failures = new Set(reports.flatMap(report => report.status === 'rejected'
    ? [report.reason instanceof Error ? report.reason.message : String(report.reason)] : []));
  if (failures.size > 0) throw new Error([...failures].join(', '));
}

/**
 * Keep a repository that never connected out before it would join by itself. Null when it has a connection, also one a
 * background join has just made: leaving that is another matter. Only a Deployment that was already asked about the
 * repository hears of it.
 */
export async function keepOut(root: string, opts: RepositoryReportOptions, unreported: Unreported): Promise<{ discarded: number } | null> {
  const { mycoHome, now } = opts, keys = rootKeysFor(root, mycoHome);
  const asked = [...new Set(listAutoJoinStates(mycoHome).filter(state => keys.includes(state.rootKey)).map(state => deploymentUrl(state.serverUrl)))];
  const marked = withRegistryLock(() => {
    if (readRegistryEntryResult(root, mycoHome).status !== 'missing') return false;
    // Only a join here ends it, as the person is told: a connection a server still holds for the repository does not.
    markLeft(keys[0]!, mycoHome, now, { locked: true, explicitJoinOnly: true, repository: { root, serverUrl: repositorySentTo(root, mycoHome) ?? undefined } });
    return true;
  }, mycoHome);
  if (!marked) return null;
  const discarded = listPending({ mycoHome, now }).filter(pending => keys.includes(pending.rootKey)).reduce((sum, pending) => sum + pending.sessions, 0);
  forgetRepositoryAutoJoin(root, keys, asked, mycoHome);
  clearMissingMembership(root, mycoHome);
  await tellLeft(asked, keys, opts, unreported);
  return { discarded };
}

type Unreported = (serverUrl: string, error: unknown) => void;

/** Tell each of these Deployments this machine is signed in to that the repository was left. */
async function tellLeft(servers: readonly string[], keys: readonly string[], opts: RepositoryReportOptions, unreported: Unreported): Promise<void> {
  for (const serverUrl of servers) {
    try {
      const membership = readDeploymentMembership(serverUrl, opts.mycoHome);
      if (membership === null) continue;
      assertDeploymentTokenPair(membership, opts.mycoHome);
      await reportRepositoryLeft(serverUrl, keys, opts);
    } catch (error) { unreported(serverUrl, error); }
  }
}

/**
 * Opt a repository out locally, and tell the Deployment it sent to that its connection ended. Another one that still
 * holds a connection for it, from before it was moved, hears so too: it would take the repository back by itself.
 */
export async function optOut(root: string, sentTo: string | undefined, opts: RepositoryReportOptions, unreported: Unreported): Promise<void> {
  const { mycoHome } = opts, keys = rootKeysFor(root, mycoHome);
  markLeft(keys[0]!, mycoHome, opts.now, { repository: { root, serverUrl: sentTo } });
  const own = sentTo === undefined ? [] : [deploymentUrl(sentTo)];
  const others = listDeploymentMemberships(mycoHome).filter(membership => !own.includes(deploymentUrl(membership.serverUrl)));
  // What they hold is read now: a choice made there since the last read counts as well.
  await Promise.all(others.map(membership => seedMachineSettings(membership, opts)));
  const servers = [...own, ...others.map(membership => deploymentUrl(membership.serverUrl))
    .filter(serverUrl => keys.some(key => Object.prototype.hasOwnProperty.call(machineAutoJoinLeaves(serverUrl, mycoHome).connectRoots, key)))];
  forgetRepositoryAutoJoin(root, keys, servers, mycoHome);
  await tellLeft(servers, keys, opts, unreported);
}
