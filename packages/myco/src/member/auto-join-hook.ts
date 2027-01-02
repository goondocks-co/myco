import { retirement, retirementPath } from './routing.js';
import { pathIsAbsent, writePrivateFileAtomic } from './store.js';
/**
 * What a hook does in a repository it holds no connection for (#1547): spool into the repository's pending spool, ask
 * for a join when one is due and kick the member helper's join bucket to make it, and say once per session why a
 * repository is not captured, and what is held of it. Nothing here dials the Deployment: the hook's budget is spent on
 * the harness alone, and the helper is started as every helper is (`kickHelper`), out of the harness's job where it can
 * leave it.
 */
import { HOOK_CONFIG } from '../hooks/hook-config.generated.js';
import {
  rootKeysFor, listLeftRepositories, canConnectOnDashboard, joinStanding, JOIN_BUCKET, noticeOnce, notCapturedNotice, recordSessionSeen, requestJoin, rootKeyFor, silentRepository, sweepDone, readAutoJoinState, sessionMetUnconnected, pendingImportsDue, readOptOutStatus, awaitingProjectDue,
} from './auto-join.js';
import { kickHelper } from './helper.js';
import type { DetachedSpawn } from '../runtime/spawn-detached.js';
import type { CredentialRecord } from './credential.js';
import { defaultMembership } from './default-deployment.js';
import { heldFrom } from './git-folders.js';
import { pendingSpool, readHeldEnd, type HeldRepository } from './pending.js';
import { withRegistryLock, deploymentUrl, readRegistryEntryResult } from './registry.js';
import { waitsForAnother } from './session-owner.js';
import { MemberSpool } from './spool.js';

/** What a hook holds in a repository with no connection: the pending spool and the credential it is built under, and what to tell the person. */
export interface AutoJoinHold {
  /** The repository the hook is in. */
  repo: HeldRepository & { serverUrl: string };
  /** The pending spool, read and staged through, or null where the repository spools nothing: outside the folders, or past the cap. */
  spool: MemberSpool | null;
  /** The default Deployment's membership, as the record a pending run is built under. It names no project. */
  credential: CredentialRecord;
  notice: string | null;
}

/** Whether a hook's answer reaches the agent, so a notice in it is read: a session start that takes an injection, or a prompt. */
export function hookTakesNotice(hookName: string, agent: string): boolean {
  if (hookName === 'user-prompt-submit') return true;
  return hookName === 'session-start' && HOOK_CONFIG[agent]?.capabilities.sessionStartInjection === true;
}

const runsHook = (agent: string, hook: string): boolean => Object.values(HOOK_CONFIG[agent]?.hookEvents ?? {}).some(event => event.hook === hook);

/** Whether the agent runs a hook at each prompt and reads its answer. */
const promptTakesNotice = (agent: string): boolean => HOOK_CONFIG[agent]?.capabilities.promptSubmitInjection === true && runsHook(agent, 'user-prompt-submit');

export function projectGoneNotice(root: string, sessionId: string, home: string, now: number, canNotify: boolean): string | null {
  const marks = listLeftRepositories(home).filter(item => 'projectId' in item);
  if (!marks.length) return null;
  const keys = rootKeysFor(root, home);
  const mark = marks.find(item => keys.includes(item.key));
  if (!mark || 'error' in mark || !mark.serverUrl || !mark.projectId) return null;
  const route = { serverUrl: mark.serverUrl, projectId: mark.projectId };
  return withRegistryLock(() => {
    const held = retirement(route, home);
    if (!held || !canNotify) return LEFT_ALONE;
    const told = retirementPath(route, home) + '.noticed';
    const spool = new MemberSpool(route, { mycoHome: home, initialize: false });
    if (!pathIsAbsent(told) && !spool.stateSessionIds().includes(sessionId) && !spool.sessionIds().includes(sessionId)) return LEFT_ALONE;
    if (!noticeOnce(`${route.projectId}/${held.at}/${sessionId}`, home, now, route.serverUrl, 'project-gone')) return LEFT_ALONE;
    writePrivateFileAtomic(told, String(held.at));
    return `You are not in this folder's Project on ${route.serverUrl}, so Myco stopped capturing here. An administrator can add you: capture then starts again by itself, and what was held on this machine is sent. If the Project was removed, run \`myco member join\` here to connect this folder to another one. \`myco doctor\` shows what is held.`;
  }, home);
}

/** A connected session that started without project tools needs a client reconnect. */
export function connectedToolsNotice(opts: { root: string; hookName: string; agent: string; sessionId: string; mycoHome: string; now: number; spawn?: DetachedSpawn }): string | null {
  const text = HOOK_CONFIG[opts.agent]?.mcpReconnectNotice;
  if (text === undefined || !hookTakesNotice(opts.hookName, opts.agent)) return null;
  const binding = readRegistryEntryResult(opts.root, opts.mycoHome);
  if (binding.status !== 'present') return null;
  const serverUrl = binding.entry.serverUrl;
  const rootKey = rootKeyFor(opts.root, opts.mycoHome);
  const state = readAutoJoinState(rootKey, opts.mycoHome, serverUrl);
  if (!sessionMetUnconnected(rootKey, opts.sessionId, opts.mycoHome, serverUrl)) return null;
  if (state?.mcpReady === undefined) {
    requestJoin(opts.root, rootKey, serverUrl, opts.mycoHome, opts.now);
    kickHelper({ projectId: JOIN_BUCKET, mycoHome: opts.mycoHome, spawn: opts.spawn, now: () => opts.now });
    return null;
  }
  if (state.outcome !== 'joined' || !state.mcpReady.includes(opts.agent)) return null;
  return noticeOnce(opts.sessionId, opts.mycoHome, opts.now, serverUrl, 'tools') ? text : null;
}

/** A repository left with `myco member leave`: its hooks capture, hold and say nothing. */
export const LEFT_ALONE = 'left';

/** Wake the join bucket from a folder whose Project no longer answers, so it asks whether the person is in it again. */
export function wakeAwaitingProject(opts: { mycoHome: string; now: number; spawn?: DetachedSpawn }): void {
  if (awaitingProjectDue(opts.mycoHome, opts.now)) kickHelper({ projectId: JOIN_BUCKET, mycoHome: opts.mycoHome, spawn: opts.spawn, now: () => opts.now });
}

/** Wake actionable history through the detached join bucket, after a hook's capture or an explicit resume. */
export function wakePendingImports(opts: { mycoHome: string; now: number; spawn?: DetachedSpawn }): void {
  if (pendingImportsDue(opts.mycoHome, opts.now)) kickHelper({ projectId: JOIN_BUCKET, mycoHome: opts.mycoHome, spawn: opts.spawn, now: () => opts.now });
}

/**
 * The hold for a hook at `root`; {@link LEFT_ALONE} for a repository left with `myco member leave`; or null where
 * auto-join has no hold: a connected repository, no default Deployment, or a repository the machine never captures.
 * Notices reach the agent in the hook's answer; unavailable connection decisions are reported on stderr.
 *
 * Asking for a join, and kicking the helper's join bucket, are handed to `later`, never done here: the hook runs them
 * once its own capture is appended, so a request that cannot be written costs the join a hook, never the capture.
 */
export function autoJoinHold(opts: {
  root: string; hookName: string; agent: string; sessionId: string; mycoHome: string; now: number; env?: NodeJS.ProcessEnv; spawn?: DetachedSpawn;
  later: (step: () => void) => void;
}): AutoJoinHold | typeof LEFT_ALONE | null {
  const binding = readRegistryEntryResult(opts.root, opts.mycoHome);
  if (binding.status !== 'missing') return null;
  const membership = defaultMembership(opts.mycoHome);
  if (membership === null) return null;
  const serverUrl = deploymentUrl(membership.serverUrl);
  const join = (): void => { kickHelper({ projectId: JOIN_BUCKET, mycoHome: opts.mycoHome, spawn: opts.spawn, now: () => opts.now }); };
  if (silentRepository(opts.root, { mycoHome: opts.mycoHome, env: opts.env })) return null;
  const rootKey = rootKeyFor(opts.root, opts.mycoHome);
  const hold = (notice: string | null): AutoJoinHold => {
    const repo = { root: opts.root, rootKey, serverUrl, from: heldFrom(opts.root) };
    return {
      repo, spool: pendingSpool(repo, { mycoHome: opts.mycoHome, now: opts.now, login: { memberId: membership.memberId } }),
      credential: { serverUrl, token: membership.token, tokenId: membership.tokenId, memberId: membership.memberId, projectId: '', source: 'registry', root: opts.root },
      notice,
    };
  };
  // Left with `myco member leave`: nothing is captured, held or said, until the repository is connected again. The
  // cached settings can be newer than the ones the last attempt read: a repository they place elsewhere (its folder now
  // captured, or connected from "Needs you") is tried again at once. Any other waits out its backoff.
  let current: ReturnType<typeof joinStanding>;
  try { current = joinStanding(opts.root, rootKey, serverUrl, opts.mycoHome, opts.now); }
  catch (error) {
    const optOut = readOptOutStatus(rootKey, opts.mycoHome);
    if (optOut.status === 'left') return LEFT_ALONE;
    process.stderr.write(`myco: automatic connection for ${opts.root} is unavailable: ${error instanceof Error ? error.message : String(error)}${optOut.status === 'unavailable' ? '; ' + optOut.message : ''}\n`);
    return hold(null);
  }
  const { standing, leaves, state, asked } = current;
  if (standing === 'left') return LEFT_ALONE;
  // Repositories met before auto-join existed are swept once, by the helper's join bucket.
  if (!sweepDone(opts.mycoHome)) opts.later(join);
  // A new session lets the helper learn about a dashboard connection before the retry is due: at its start, or at the
  // first hook of an agent that announces none.
  const checkConnection = (opts.hookName === 'session-start' || !runsHook(opts.agent, 'session-start')) && !sessionMetUnconnected(rootKey, opts.sessionId, opts.mycoHome, serverUrl) && canConnectOnDashboard(state);
  opts.later(() => recordSessionSeen(rootKey, opts.sessionId, opts.mycoHome, serverUrl, membership));
  if (standing === 'due' || (standing === 'waiting' && checkConnection)) {
    opts.later(() => requestJoin(opts.root, rootKey, serverUrl, opts.mycoHome, opts.now));
    opts.later(join);
  }
  // Every repository that has not joined holds what its hooks capture, for the TTL or to the cap: connecting it, from
  // "Needs you" or with `myco member join`, delivers it.
  const capture = hold(null);
  // Where a prompt's answer reaches the agent, the notice waits for it: by then the check has been made.
  // What another member was told of the repository is not this one's to hear.
  const text = state === null || waitsForAnother(state.memberId, membership) || (checkConnection && opts.hookName === 'session-start' && promptTakesNotice(opts.agent)) ? null : notCapturedNotice({ ...state, serverUrl }, { autoJoinRoots: leaves.autoJoinRoots, asked }, readHeldEnd(rootKey, opts.mycoHome, serverUrl));
  const notice = text !== null && hookTakesNotice(opts.hookName, opts.agent) && noticeOnce(opts.sessionId, opts.mycoHome, opts.now, serverUrl) ? text : null;
  return { ...capture, notice };
}
