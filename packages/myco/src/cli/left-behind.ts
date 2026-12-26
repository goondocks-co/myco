/**
 * What a person at a terminal is told of the servers their repositories sent to before (`member/left-behind.ts`).
 *
 * Each earlier server is asked, with the sign-in this machine still holds there, how many of the person's own sessions
 * its project keeps. The question has a short deadline of its own, and any answer but a number leaves the line without
 * one. Nothing is said, and nobody is asked, where the output is not a terminal: an agent runs these commands too, and
 * what it reads is captured by the server the repository sends to now.
 */
import { OWN_SESSION_COUNT_MAX, OWN_SESSION_COUNT_PATH } from '@goondocks/myco-shared/member-protocol';
import type { RequestBudget } from '../member/budget.js';
import { forgetLeftBehind, leftBehind, type EndedConnection } from '../member/left-behind.js';
import { readDeploymentIdentity } from '../member/legacy-confirmation.js';
import { refreshMembership } from '../member/refresh.js';
import { readRegistryEntryResult, withRegistryLock } from '../member/registry.js';
import { memberRoutingIdentity } from '../member/routing.js';
import { MemberSpool } from '../member/spool.js';
import { ServerClient, type FetchLike } from '../member/transport.js';

/** How long the earlier servers have to answer, all together. */
const COUNT_DEADLINE_MS = 3_000;
const DISMISS = 'myco cutover --dismiss-earlier-copies';

export interface LeftBehindDeps {
  fetch?: FetchLike;
  now?: () => number;
  /** Whether a person reads the output; by default, whether standard output is a terminal. */
  terminal?: boolean;
}

/** The sessions the person still has there: a number, `unknown` where the server did not say, or `here` where the earlier address is the server in use now. */
type Remaining = number | 'unknown' | 'here';

async function remaining(one: EndedConnection, mycoHome: string, deps: LeftBehindDeps, budget: RequestBudget): Promise<Remaining> {
  const client = async (serverUrl: string, projectId: string, memberId?: string): Promise<ServerClient | null> => {
    const { membership } = await refreshMembership(serverUrl, { mycoHome, budget, fetch: deps.fetch, now: deps.now });
    // Someone else's number would be a number about someone else.
    if (membership === null || (memberId !== undefined && membership.memberId !== undefined && membership.memberId !== memberId)) return null;
    return new ServerClient({ serverUrl, token: membership.token, projectId }, deps.fetch ?? globalThis.fetch, { mycoHome });
  };
  try {
    const earlier = await client(one.serverUrl, one.projectId, one.memberId);
    if (earlier === null) return 'unknown';
    const current = readRegistryEntryResult(one.root, mycoHome);
    if (current.status === 'present' && current.entry.projectId === one.projectId) {
      const now = await client(current.entry.serverUrl, one.projectId);
      const [before, after] = await Promise.all([readDeploymentIdentity(earlier, budget), now === null ? null : readDeploymentIdentity(now, budget)]);
      if (before.state === 'known' && after?.state === 'known' && before.id === after.id) return 'here';
    }
    const answer = await earlier.postPersisted(OWN_SESSION_COUNT_PATH, {}, budget);
    const held = answer.class === 'acked' ? answer.body.count : undefined;
    return typeof held === 'number' && Number.isSafeInteger(held) && held >= 0 ? held : 'unknown';
  } catch { return 'unknown'; }
}

/** Whether capture for that connection still waits on this machine to be sent there. */
const stillSending = (one: EndedConnection, mycoHome: string): boolean => {
  const spool = new MemberSpool(memberRoutingIdentity(one), { mycoHome, initialize: false, createReadLocks: false });
  return spool.sessionIds().length + spool.transcriptBacklogIds().length > 0;
};

function sessionsLeft(held: number | 'unknown'): string {
  if (held === 'unknown') return 'Some of your sessions may still be there; they could not be counted.';
  const number = held.toLocaleString('en-US');
  return held >= OWN_SESSION_COUNT_MAX ? `${number} or more of your sessions are still there.` : `${number} of your sessions ${held === 1 ? 'is' : 'are'} still there.`;
}

const NEXT = `An administrator of that server can delete sessions, each on its own page. To stop seeing this, run \`${DISMISS}\`.`;

export interface LeftBehindLine { serverUrl: string; projectId: string; line: string }

/** One line for each earlier server and project, in the words `opening` starts it with. What nothing is left of is forgotten and not said. */
async function lines(records: readonly EndedConnection[], opening: (one: EndedConnection) => string, mycoHome: string, deps: LeftBehindDeps): Promise<LeftBehindLine[]> {
  if (records.length === 0 || !(deps.terminal ?? process.stdout.isTTY === true)) return [];
  const places = new Map<string, EndedConnection[]>();
  for (const one of records) {
    const place = JSON.stringify([one.serverUrl, one.projectId]);
    places.set(place, [...(places.get(place) ?? []), one]);
  }
  const budget: RequestBudget = { connectTimeoutMs: COUNT_DEADLINE_MS, requestTimeoutMs: COUNT_DEADLINE_MS, capped: true, signal: AbortSignal.timeout(COUNT_DEADLINE_MS) };
  const asked = await Promise.all([...places.values()].map(async ([first, ...others]) => ({ all: [first!, ...others], held: await remaining(first!, mycoHome, deps, budget) })));
  const done = asked.filter(({ all, held }) => held === 'here' || (held === 0 && !stillSending(all[0]!, mycoHome))).flatMap(({ all }) => all);
  if (done.length > 0) withRegistryLock(() => forgetLeftBehind(done, mycoHome), mycoHome);
  return asked.flatMap(({ all: [one], held }) => held === 'here' || held === 0 ? []
    : [{ serverUrl: one!.serverUrl, projectId: one!.projectId, line: `${opening(one!)} ${sessionsLeft(held)} ${NEXT}` }]);
}

/** What `myco member status` and `myco doctor` keep saying until it is dealt with. */
export const leftBehindLines = (mycoHome: string, deps: LeftBehindDeps): Promise<LeftBehindLine[]> =>
  lines(leftBehind(mycoHome), one => `${one.root} sent to ${one.serverUrl} before.`, mycoHome, deps);

/** What the command that just replaced these connections says of them. `named` says which repository, where the command connects several. */
export const replacedLines = async (replaced: readonly EndedConnection[], mycoHome: string, deps: LeftBehindDeps, named = false): Promise<string[]> =>
  (await lines(replaced, one => `${named ? one.root : 'This repository'} sent to ${one.serverUrl} until now.`, mycoHome, deps)).map(({ line }) => line);

/** Forget every earlier server at the person's word. Answers what was forgotten. */
export const dismissLeftBehind = (mycoHome: string): EndedConnection[] => withRegistryLock(() => {
  const held = leftBehind(mycoHome);
  if (held.length > 0) forgetLeftBehind(held, mycoHome);
  return held;
}, mycoHome);
