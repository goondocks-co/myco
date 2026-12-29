/**
 * What a person at a terminal is told of the servers their repositories sent to before (`member/left-behind.ts`).
 *
 * Each earlier server is asked, with the sign-in this machine still holds there, how many of the person's own sessions
 * its project keeps. The question has a short deadline of its own, and any answer but a number leaves the line without
 * one. Nothing is said, and nobody is asked, where no person is known to read the output: an agent runs these commands
 * too, and what it reads is captured by the server the repository sends to now.
 */
import { OWN_SESSION_COUNT_MAX, OWN_SESSION_COUNT_PATH } from '@goondocks/myco-shared/member-protocol';
import type { RequestBudget } from '../member/budget.js';
import { forgetLeftBehind, leftBehind, leftBehindPath, type EndedConnection } from '../member/left-behind.js';
import { readDeploymentIdentity } from '../member/legacy-confirmation.js';
import { acquireRegistryLock, readDeploymentMembership, readRegistryEntryResult } from '../member/registry.js';
import { PERSON_READS_ENV } from '../member/refresh-setup.js';
import { memberRoutingIdentity } from '../member/routing.js';
import { MemberSpool } from '../member/capture-observations.js';
import { ServerClient, type FetchLike } from '../member/transport.js';
import { startedByHookHost } from '../hooks/host.js';
import { canonicalRootIdentity } from '../utils/git-files.js';

/** How long the earlier servers have to answer, all together. */
const COUNT_DEADLINE_MS = 3_000;
const DISMISS = 'myco cutover --dismiss-earlier-copies';

export interface LeftBehindDeps {
  fetch?: FetchLike;
  env?: NodeJS.ProcessEnv;
  /** Whether a person reads the output; by default, whether it is a terminal no agent's session is known to have opened, or is shown on one by `myco update`. */
  terminal?: boolean;
}

/** Whether a person reads the output: a terminal, and not one an agent's session is known to have opened. */
export const personReads = (deps: Pick<LeftBehindDeps, 'terminal' | 'env'>): boolean =>
  deps.terminal ?? ((process.stdout.isTTY === true || (deps.env ?? process.env)[PERSON_READS_ENV] === '1') && !startedByHookHost(deps.env ?? process.env));

/** What one earlier server and project still holds. */
interface Remaining {
  /** The records the person is told of. */
  left: EndedConnection[];
  /** The records to forget: their folder uses that server now, or none of the person's sessions are there and none wait here to be sent. */
  done: EndedConnection[];
  /** How many of the person's sessions are there, or null where that is not known. */
  held: number | null;
}

/** Asks with the sign-ins as this machine holds them: none is renewed, so no lock is held, nothing is written, and one that is over is an answer without a number. */
async function remaining(all: readonly EndedConnection[], mycoHome: string, deps: LeftBehindDeps, budget: RequestBudget): Promise<Remaining> {
  const { serverUrl, projectId } = all[0]!;
  const client = (record: { serverUrl: string; token: string }): ServerClient => new ServerClient({ serverUrl: record.serverUrl, token: record.token, projectId }, deps.fetch ?? globalThis.fetch, { mycoHome });
  const unknown: Remaining = { left: [...all], done: [], held: null };
  try {
    const membership = readDeploymentMembership(serverUrl, mycoHome);
    if (membership === null) return unknown;
    const earlier = client(membership);
    const moved = all.map(one => {
      const now = readRegistryEntryResult(one.root, mycoHome);
      return now.status === 'present' && now.entry.projectId === projectId ? now.entry : null;
    });
    const identity = async (at: ServerClient): Promise<string | null> => {
      const answer = await readDeploymentIdentity(at, budget).catch(() => null);
      return answer?.state === 'known' ? answer.id : null;
    };
    const before = moved.some(entry => entry !== null) ? await identity(earlier) : null;
    const same = await Promise.all(moved.map(async entry => before !== null && entry !== null && await identity(client(entry)) === before));
    const here = all.filter((_, at) => same[at]);
    const others = all.filter((_, at) => !same[at]);
    // Someone else's number would be a number about someone else.
    const own = others.filter(({ memberId }) => memberId === undefined || membership.memberId === undefined || memberId === membership.memberId);
    if (own.length === 0) return { left: others, done: here, held: null };
    const answer = await earlier.postPersisted(OWN_SESSION_COUNT_PATH, {}, budget, 'none').catch(() => null);
    const held = answer?.class === 'acked' ? answer.body.count : undefined;
    if (held === 0) {
      // Zero for the person signed in there. Whose sessions a record without a member id means is not known, so it stays, without a number.
      const theirs = own.filter(({ memberId }) => memberId !== undefined && memberId === membership.memberId);
      const spool = new MemberSpool(memberRoutingIdentity(all[0]!), { mycoHome, initialize: false, createReadLocks: false });
      // What waits here may still go there, so until nothing does the place is said.
      return spool.knownEmpty() ? { left: own.filter(one => !theirs.includes(one)), done: [...here, ...theirs], held: null } : { left: own, done: here, held: null };
    }
    return { left: own, done: here, held: typeof held === 'number' && Number.isSafeInteger(held) && held > 0 ? held : null };
  } catch { return unknown; }
}

/** Every folder that left the same place, by name. */
function folders(left: readonly EndedConnection[]): string {
  const roots = [...new Set(left.map(({ root }) => root))];
  return roots.length === 1 ? roots[0]! : `${roots.slice(0, -1).join(', ')} and ${roots.at(-1)}`;
}

function sessionsLeft(held: number | null): string {
  if (held === null) return 'Some of your sessions may still be there; they could not be counted.';
  const number = held.toLocaleString('en-US');
  return held >= OWN_SESSION_COUNT_MAX ? `${number} or more of your sessions are still there.` : `${number} of your sessions ${held === 1 ? 'is' : 'are'} still there.`;
}

const NEXT = `You can delete the ones that are only yours on that server’s Sessions page; an administrator can delete any. To stop seeing this, run \`${DISMISS}\`.`;

export interface LeftBehindLine { serverUrl: string; projectId: string; line: string }

/** One line for each earlier server and project, in the words `opening` starts it with for the folders that left it. What nothing is left of is forgotten and not said. */
async function lines(records: readonly EndedConnection[], opening: (left: readonly EndedConnection[], serverUrl: string) => string, mycoHome: string, deps: LeftBehindDeps): Promise<LeftBehindLine[]> {
  if (records.length === 0 || !personReads(deps)) return [];
  const places = new Map<string, EndedConnection[]>();
  for (const one of records) {
    const place = JSON.stringify([one.serverUrl, one.projectId]);
    places.set(place, [...(places.get(place) ?? []), one]);
  }
  const budget: RequestBudget = { connectTimeoutMs: COUNT_DEADLINE_MS, requestTimeoutMs: COUNT_DEADLINE_MS, capped: true, signal: AbortSignal.timeout(COUNT_DEADLINE_MS) };
  const asked = await Promise.all([...places.values()].map(all => remaining(all, mycoHome, deps, budget)));
  const done = asked.flatMap(one => one.done);
  if (done.length > 0) forgetIfFree(done, mycoHome);
  return asked.flatMap(({ left, held }) => left.slice(0, 1).map(({ serverUrl, projectId }) =>
    ({ serverUrl, projectId, line: `${opening(left, serverUrl)} ${sessionsLeft(held)} ${NEXT}` })));
}

/** Forget what is dealt with, unless another command holds the registry: then it is asked and forgotten the next time. */
function forgetIfFree(done: readonly EndedConnection[], mycoHome: string): void {
  const lease = acquireRegistryLock(mycoHome);
  if (!lease.acquired) return;
  try { forgetLeftBehind(done, mycoHome); } finally { lease.lock.release(); }
}

/** What `myco member status` and `myco doctor` keep saying until it is dealt with: of every repository, or of the one whose folder is named. */
export const leftBehindLines = (mycoHome: string, deps: LeftBehindDeps, root?: string): Promise<LeftBehindLine[]> =>
  lines((leftBehind(mycoHome) ?? []).filter(({ identity }) => root === undefined || identity === canonicalRootIdentity(root)), (left, serverUrl) => `${folders(left)} sent to ${serverUrl} before.`, mycoHome, deps);

/** What the command that just replaced these connections says of them. `named` says which repository, where the command connects several. */
export const replacedLines = async (replaced: readonly EndedConnection[], mycoHome: string, deps: LeftBehindDeps, named = false): Promise<string[]> =>
  (await lines(replaced, (left, serverUrl) => `${named ? folders(left) : 'This repository'} sent to ${serverUrl} until now.`, mycoHome, deps)).map(({ line }) => line);

/** Forget every earlier server at the person's word. Answers what was forgotten; throws, with what to do, where it was not. */
export function dismissLeftBehind(mycoHome: string): EndedConnection[] {
  const unchanged = `the record of earlier servers could not be changed, so nothing was dismissed. Check that you can read and write ${leftBehindPath(mycoHome)}, or delete it if it is damaged, then run this again.`;
  const held = leftBehind(mycoHome);
  if (held === null) throw new Error(unchanged);
  if (held.length === 0) return held;
  const lease = acquireRegistryLock(mycoHome);
  if (!lease.acquired) throw new Error('another Myco command is changing this machine\'s connections, so nothing was dismissed. Run this again in a moment.');
  try { if (!forgetLeftBehind(held, mycoHome)) throw new Error(unchanged); } finally { lease.lock.release(); }
  return held;
}
