/**
 * Capture that waits for the member who captured it to sign in (#2836), and when it ends.
 *
 * A session is sent only as the member it names. While another member is signed in at its server, or nobody is, it stays
 * where it is, in a project's spool or held for a repository not connected yet. Each member's wait has a clock of its
 * own for each server, started when their capture is first found waiting and cleared when they sign in; once it has run
 * for `PENDING_UNASKED_TTL_MS` their undelivered sessions there are removed. Nothing a server answers one member moves
 * another's clock.
 */
import { count } from '@goondocks/myco-shared/count-words';
import { heldPlaces, PENDING_UNASKED_TTL_MS } from './pending.js';
import { deploymentUrl, readDeploymentMembershipResult } from './registry.js';
import { listSpoolDestinationsResult } from './routing.js';
import { waitsForAnother, type Login } from './session-owner.js';
import { MemberSpool } from './spool.js';
import { changeWaits, readWaits } from './waiting-clocks.js';

/** A place undelivered sessions are kept, the member each named one names, and how those that are over are removed. */
interface Place { serverUrl: string; named: Map<string, string>; discard: (over: (memberId: string | undefined) => boolean) => number }

function places(mycoHome: string): Place[] {
  const projects = listSpoolDestinationsResult(mycoHome).destinations.map((route): Place => {
    const spool = new MemberSpool(route, { mycoHome, initialize: false, createReadLocks: false });
    const named = spool.namedSessions();
    return { serverUrl: deploymentUrl(route.serverUrl), named, discard: (over) => [...named.keys()].filter((id) => spool.discardSession(id, over)).length };
  });
  return [...projects, ...heldPlaces(mycoHome).map(({ serverUrl, spool, sessions, discard }): Place => ({
    serverUrl: deploymentUrl(serverUrl), discard, named: spool.namedSessions(sessions()),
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

function waitingServers(mycoHome: string): WaitingServer[] {
  const servers = new Map<string, WaitingServer>();
  for (const place of places(mycoHome)) {
    const login = servers.get(place.serverUrl)?.login ?? loginAt(place.serverUrl, mycoHome);
    if (login === undefined) continue;
    const server: WaitingServer = servers.get(place.serverUrl) ?? { serverUrl: place.serverUrl, login, members: new Map(), places: [] };
    servers.set(place.serverUrl, server);
    server.places.push(place);
    for (const [sessionId, memberId] of place.named) {
      if (waitsForAnother(memberId, login)) server.members.set(memberId, (server.members.get(memberId) ?? new Set()).add(sessionId));
    }
  }
  return [...servers.values()];
}

/** Start the clock of every member whose capture waits for them, stop the others', and remove the capture of those whose time is over. */
export function reviewWaitingMembers(mycoHome: string, now: number): void {
  for (const { serverUrl, members, places } of waitingServers(mycoHome)) {
    if (members.size === 0 && Object.keys(readWaits(serverUrl, mycoHome)).length === 0) continue;
    const ended = new Set<string>();
    changeWaits(serverUrl, mycoHome, (held) => Object.fromEntries([...members.keys()].map((memberId) => {
      const wait = held[memberId] ?? { since: now };
      if (now >= wait.since + PENDING_UNASKED_TTL_MS) ended.add(memberId);
      return [memberId, wait];
    })));
    if (ended.size === 0) continue;
    // Asked again under each session's lock: someone may have signed in since.
    const over = (memberId: string | undefined): boolean => {
      const login = loginAt(serverUrl, mycoHome);
      return memberId !== undefined && ended.has(memberId) && login !== undefined && waitsForAnother(memberId, login);
    };
    const sessions = places.filter((place) => [...place.named.values()].some((memberId) => ended.has(memberId))).reduce((sum, place) => sum + place.discard(over), 0);
    if (sessions > 0) process.stderr.write(`[myco] member: ${count(sessions, 'session')} for ${serverUrl} removed: nobody signed in as the person who captured them for ${PENDING_UNASKED_TTL_MS / 86_400_000} days\n`);
  }
}

/** What a person is told of the capture that waits here for someone else to sign in: one line for each server. */
export function waitingMemberLines(mycoHome: string, now: number, serverUrl?: string): string[] {
  return waitingServers(mycoHome).filter((server) => serverUrl === undefined || server.serverUrl === deploymentUrl(serverUrl)).flatMap((server) => {
    if (server.members.size === 0) return [];
    const waits = readWaits(server.serverUrl, mycoHome);
    const ends = Math.min(...[...server.members.keys()].map((memberId) => (waits[memberId]?.since ?? now) + PENDING_UNASKED_TTL_MS));
    const sessions = [...server.members.values()].reduce((sum, ids) => sum + ids.size, 0);
    const waiting = `${count(sessions, 'session waits', 'sessions wait')} on this machine`;
    const kept = `Nothing is lost until ${new Date(Math.max(ends, now)).toISOString().slice(0, 10)}.`;
    if (server.login === null) {
      return [`${waiting} for the person who captured ${sessions === 1 ? 'it' : 'them'} to sign in to ${server.serverUrl} again. If that is you, run \`myco login ${server.serverUrl}\`. ${kept}`];
    }
    return [`${waiting} for ${server.members.size === 1 ? 'another person who uses' : 'other people who use'} this computer to sign in to ${server.serverUrl}. Myco sends ${sessions === 1 ? 'it' : 'them'} then. ${kept}`];
  });
}
