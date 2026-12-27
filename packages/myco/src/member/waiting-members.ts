/**
 * Capture that waits for the member who captured it to sign in (#2836), and when it ends.
 *
 * A session is sent only as the member it names. While another member is signed in at its server, or nobody is, it stays
 * where it is, in a project's spool or held for a repository not connected yet; so it does while the login in use does
 * not say whose it is. Each member's wait has a clock of its own for each server, started when their capture is first
 * found waiting and cleared when they sign in or nothing of theirs is left; once it has run for `PENDING_UNASKED_TTL_MS`
 * their undelivered sessions there are removed. Nothing a server answers one member moves another's clock. A session
 * whose member cannot be told waits too, with no clock, until a person says it is theirs.
 */
import { count } from '@goondocks/myco-shared/count-words';
import { heldPlaces, PENDING_UNASKED_TTL_MS } from './pending.js';
import { deploymentUrl, readDeploymentMembershipResult } from './registry.js';
import { listSpoolDestinationsResult } from './routing.js';
import { recordedOwners, recordOwner, waitsForAnother, type Login, type Owner } from './session-owner.js';
import { updateSessionState } from './session-state.js';
import { MemberSpool } from './spool.js';
import { changeWaits, clearOtherWaits, lookedAt, readWaits, waitedBy } from './waiting-clocks.js';

/** The sessions of `ids`, by default every undelivered one of the spool, that wait for someone or could, each with whose it is: null where that cannot be told. */
export function namedSessions(spool: MemberSpool, ids: readonly string[] = [...spool.sessionIds(), ...spool.transcriptBacklogIds()]): Map<string, string | null> {
  const recorded = recordedOwners(spool.dir);
  return new Map(ids.flatMap((id) => {
    const memberId = spool.ownerOf(id, recorded);
    return memberId === undefined ? [] : [[id, memberId] as const];
  }));
}

/** A place undelivered sessions are kept, whose each is, the same asked again, and how those that are over are removed. */
interface Place { serverUrl: string; spool: MemberSpool; named: Map<string, string | null>; left: () => Map<string, string | null>; discard: (over: (memberId: Owner) => boolean) => number }

function places(mycoHome: string): Place[] {
  const projects = listSpoolDestinationsResult(mycoHome).destinations.map((route): Place => {
    const spool = new MemberSpool(route, { mycoHome, initialize: false, createReadLocks: false });
    const named = namedSessions(spool);
    return { serverUrl: deploymentUrl(route.serverUrl), spool, named, left: () => namedSessions(spool), discard: (over) => [...named.keys()].filter((id) => spool.discardSession(id, over)).length };
  });
  return [...projects, ...heldPlaces(mycoHome).map(({ serverUrl, spool, sessions, discard }): Place => ({
    serverUrl: deploymentUrl(serverUrl), spool, discard, named: namedSessions(spool, sessions()), left: () => namedSessions(spool, sessions()),
  }))];
}

/** One server's sessions that wait for a member who is not signed in there. */
interface WaitingServer {
  serverUrl: string;
  /** Who is signed in there now; null where nobody is. */
  login: Login | null;
  /** The sessions waiting, by the member they name. */
  members: Map<string, Set<string>>;
  places: Place[];
}

/** Who is signed in at a server; undefined where that cannot be read, and nothing is then said or ended. */
function loginAt(serverUrl: string, mycoHome: string): Login | null | undefined {
  const read = readDeploymentMembershipResult(serverUrl, mycoHome);
  return read.status === 'present' ? read.membership : read.status === 'missing' ? null : undefined;
}

function waitingServers(kept: readonly Place[], mycoHome: string): WaitingServer[] {
  const servers = new Map<string, WaitingServer>();
  for (const place of kept) {
    const login = servers.get(place.serverUrl)?.login ?? loginAt(place.serverUrl, mycoHome);
    if (login === undefined) continue;
    const server: WaitingServer = servers.get(place.serverUrl) ?? { serverUrl: place.serverUrl, login, members: new Map(), places: [] };
    servers.set(place.serverUrl, server);
    server.places.push(place);
    for (const [sessionId, memberId] of place.named) {
      if (memberId !== null && waitsForAnother(memberId, login)) server.members.set(memberId, (server.members.get(memberId) ?? new Set()).add(sessionId));
    }
  }
  return [...servers.values()];
}

/** Whether a failed review was said already: it is tried again at every look, and says the same each time. */
let failureSaid = false;

/**
 * Start the clock of every member whose capture waits for them, stop the others', and remove the capture of those whose
 * time is over. It is upkeep whatever else runs it does not depend on, so it never throws: a failure is said once.
 */
export function reviewWaitingMembers(mycoHome: string, now: number): void {
  try { review(mycoHome, now); }
  catch (error) {
    if (!failureSaid) process.stderr.write(`[myco] member: capture waiting for another person could not be looked at (${error instanceof Error ? error.message : String(error)}); it is kept, and looked at again later\n`);
    failureSaid = true;
  }
}

function review(mycoHome: string, now: number): void {
  const kept = places(mycoHome);
  clearOtherWaits(kept.map((place) => place.serverUrl), mycoHome);
  for (const { serverUrl, members, places } of waitingServers(kept, mycoHome)) {
    if (members.size === 0 && Object.keys(readWaits(serverUrl, mycoHome)).length === 0) continue;
    // Whoever signs in clears their clock under this same lock first, so a wait found over stays over until its capture is gone.
    changeWaits(serverUrl, mycoHome, (held) => {
      const login = loginAt(serverUrl, mycoHome);
      if (login === undefined) return held;
      const waits = Object.fromEntries([...members.keys()].filter((memberId) => waitsForAnother(memberId, login)).map((memberId) => [memberId, lookedAt(held[memberId], now)]));
      const ended = new Set(Object.keys(waits).filter((memberId) => waitedBy(waits[memberId], now) >= PENDING_UNASKED_TTL_MS));
      if (ended.size === 0) return waits;
      const over = (memberId: Owner): boolean => typeof memberId === 'string' && ended.has(memberId);
      const sessions = places.filter((place) => [...place.named.values()].some(over)).reduce((sum, place) => sum + place.discard(over), 0);
      if (sessions > 0) process.stderr.write(`[myco] member: ${count(sessions, 'session')} for ${serverUrl} removed: nobody signed in as the person who captured them for ${PENDING_UNASKED_TTL_MS / 86_400_000} days\n`);
      // A session still there keeps the clock it ended by, and goes at the next look.
      const left = new Set(places.flatMap((place) => [...place.left().values()]));
      return Object.fromEntries(Object.entries(waits).filter(([memberId]) => !ended.has(memberId) || left.has(memberId)));
    });
  }
}

/** The sessions kept here whose member cannot be told, by server. */
function untoldSessions(mycoHome: string): Map<string, Array<{ spool: MemberSpool; sessionId: string }>> {
  const servers = new Map<string, Array<{ spool: MemberSpool; sessionId: string }>>();
  for (const { serverUrl, spool, named } of places(mycoHome)) {
    for (const [sessionId, memberId] of named) if (memberId === null) servers.set(serverUrl, [...(servers.get(serverUrl) ?? []), { spool, sessionId }]);
  }
  return servers;
}

/** What a person is told of the capture nobody can be told to have made, and what to do: one line for each server. */
export function untoldOwnerLines(mycoHome: string): string[] {
  return [...untoldSessions(mycoHome)].map(([serverUrl, sessions]) => {
    const one = sessions.length === 1;
    return `Myco cannot tell who captured ${count(sessions.length, 'session')} on this machine for ${serverUrl}, so it keeps ${one ? 'it' : 'them'} here and sends ${one ? 'it' : 'them'} for nobody. `
      + `If ${one ? 'it is' : 'they are all'} yours, sign in with \`myco login ${serverUrl}\` and run \`myco member claim --server ${serverUrl}\`.`;
  });
}

/** Make every session kept for a server whose member cannot be told `memberId`'s, who says so, but none the record says is someone else's or cannot be read for: how many are, and how many are left. */
export function claimUntold(serverUrl: string, memberId: string, mycoHome: string): { claimed: number; left: number } {
  const sessions = untoldSessions(mycoHome).get(deploymentUrl(serverUrl)) ?? [];
  const claimed = sessions.filter(({ spool, sessionId }) => {
    if (recordOwner(spool.dir, sessionId, memberId, true) !== memberId) return false;
    updateSessionState(spool, sessionId, (state) => { state.memberId ??= memberId; });
    return true;
  }).length;
  return { claimed, left: sessions.length - claimed };
}

/** What a person is told of the capture that waits here for someone else to sign in: one line for each server. */
export function waitingMemberLines(mycoHome: string, now: number, serverUrl?: string): string[] {
  return waitingServers(places(mycoHome), mycoHome).filter((server) => serverUrl === undefined || server.serverUrl === deploymentUrl(serverUrl)).flatMap((server) => {
    if (server.members.size === 0) return [];
    const waits = readWaits(server.serverUrl, mycoHome);
    const ends = Math.min(...[...server.members.keys()].map((memberId) => now + PENDING_UNASKED_TTL_MS - (waits[memberId] === undefined ? 0 : waitedBy(waits[memberId], now))));
    const sessions = [...server.members.values()].reduce((sum, ids) => sum + ids.size, 0);
    const waiting = `${count(sessions, 'session waits', 'sessions wait')} on this machine`;
    const kept = `Nothing is lost until ${new Date(Math.max(ends, now)).toISOString().slice(0, 10)}.`;
    if (server.login === null) {
      return [`${waiting} for the person who captured ${sessions === 1 ? 'it' : 'them'} to sign in to ${server.serverUrl} again. If that is you, run \`myco login ${server.serverUrl}\`. ${kept}`];
    }
    if (server.login.memberId === undefined) {
      return [`${waiting} for the person who captured ${sessions === 1 ? 'it' : 'them'}: the sign-in in use for ${server.serverUrl} does not say whose it is. If that is you, run \`myco login ${server.serverUrl}\`. ${kept}`];
    }
    return [`${waiting} for ${server.members.size === 1 ? 'another person who uses' : 'other people who use'} this computer to sign in to ${server.serverUrl}. Myco sends ${sessions === 1 ? 'it' : 'them'} then. ${kept}`];
  });
}
