import { withFileLockSync } from '../utils/lifecycle-lock.js';
import fs from 'node:fs';
import path from 'node:path';
import { isProjectId } from './constants.js';
import { deploymentKeyFor, deploymentUrl, listRegistryEntries, membershipForUse, REGISTRY_VERSION, readDeploymentMembership, type RegistryEntry } from './registry.js';
import { assertMemberPathContained, ensurePrivateFile, memberRoot, pathIsAbsent, readPrivateJson, writePrivateFileAtomic } from './store.js';

/** The immutable destination of a member's Project state. */
export interface MemberRoutingIdentity {
  serverUrl: string;
  projectId: string;
}

export const ROUTING_FILE = 'destination.json';
export const LEGACY_MIGRATION_FILE = '.legacy-migration.json';
export const ROUTED_SPOOL_PREFIX = 'd-';

export function isRoutedSpoolNamespace(name: string): boolean {
  return /^d-[0-9a-f]{16}$/.test(name);
}

export function memberRoutingIdentity(route: MemberRoutingIdentity): MemberRoutingIdentity {
  if (!isProjectId(route.projectId) || typeof route.serverUrl !== 'string' || route.serverUrl.length === 0) throw new Error('Invalid member routing identity');
  return { serverUrl: deploymentUrl(route.serverUrl), projectId: route.projectId };
}

export function routingKey(route: MemberRoutingIdentity): string {
  const identity = memberRoutingIdentity(route);
  return `${deploymentKeyFor(identity.serverUrl)}/${identity.projectId}`;
}

export function sameRoutingIdentity(left: MemberRoutingIdentity, right: MemberRoutingIdentity): boolean {
  return left.projectId === right.projectId && deploymentUrl(left.serverUrl) === deploymentUrl(right.serverUrl);
}

export function routedSpoolDir(route: MemberRoutingIdentity, mycoHome: string): string {
  const dir = path.join(memberRoot(mycoHome), 'spool', `${ROUTED_SPOOL_PREFIX}${routingKey(route)}`);
  return dir;
}

/** Persist the destination before buffered state can be written. */
export function pinSpoolDestination(dir: string, route: MemberRoutingIdentity): void {
  pinMemberDestination(path.join(dir, ROUTING_FILE), memberRoutingIdentity(route), sameRoutingIdentity, 'Member spool');
}

/**
 * The entry a delivery sends under: its destination's membership as the registry holds it for use, without consulting
 * the repository's current binding. A read that only reports uses `routingEntry`, which writes nothing.
 */
export function liveRoutingEntry(entry: RegistryEntry, mycoHome: string): RegistryEntry {
  return heldRoutingEntry(entry, mycoHome) ?? entry;
}

/** `liveRoutingEntry`, or null once this home holds no membership of the destination. */
export function heldRoutingEntry(entry: RegistryEntry, mycoHome: string): RegistryEntry | null {
  const membership = membershipForUse(entry.serverUrl, mycoHome);
  return membership === null ? null : { ...entry, ...membership, joinedAt: entry.joinedAt, serverUrl: entry.serverUrl, projectId: entry.projectId, root: entry.root };
}

/** The membership for an immutable buffered destination, including one whose repository was rebound. */
export function routingEntry(route: MemberRoutingIdentity, mycoHome: string, bindings: readonly RegistryEntry[] = listRegistryEntries(mycoHome)): RegistryEntry | null {
  const identity = memberRoutingIdentity(route);
  const membership = readDeploymentMembership(identity.serverUrl, mycoHome);
  if (membership === null) return null;
  const binding = bindings.find((entry) => sameRoutingIdentity(entry, identity));
  return { ...membership, version: REGISTRY_VERSION, ...identity, root: binding?.root ?? '', joinedAt: binding?.joinedAt ?? membership.joinedAt };
}

export interface BufferedDestinationIssue {
  key: string;
  reason: 'store-unavailable' | 'destination-missing' | 'destination-unavailable' | 'destination-mismatch' | 'membership-unavailable';
}

/** Buffered destinations and the entries that must remain held locally. */
export function listSpoolDestinationsResult(mycoHome: string): { destinations: MemberRoutingIdentity[]; issues: BufferedDestinationIssue[] } {
  const root = path.join(memberRoot(mycoHome), 'spool');
  const issues: BufferedDestinationIssue[] = [];
  const names = (dir: string, key: string): string[] => {
    try { assertMemberPathContained(dir, mycoHome); return fs.readdirSync(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') issues.push({ key, reason: 'store-unavailable' });
      return [];
    }
  };
  const destinations: MemberRoutingIdentity[] = [];
  for (const deployment of names(root, 'spool').filter(isRoutedSpoolNamespace)) {
    for (const projectId of names(path.join(root, deployment), deployment).filter(isProjectId)) {
      const key = `${deployment.slice(ROUTED_SPOOL_PREFIX.length)}/${projectId}`;
      const dir = path.join(root, deployment, projectId);
      try {
        assertMemberPathContained(dir, mycoHome);
        const read = readPrivateJson<MemberRoutingIdentity>(path.join(dir, ROUTING_FILE));
        if (!read.ok) { issues.push({ key, reason: read.reason === 'missing' ? 'destination-missing' : 'destination-unavailable' }); continue; }
        const identity = memberRoutingIdentity(read.value);
        if (routedSpoolDir(identity, mycoHome) !== dir) { issues.push({ key, reason: 'destination-mismatch' }); continue; }
        destinations.push(identity);
      } catch { issues.push({ key, reason: 'destination-unavailable' }); }
    }
  }
  return { destinations, issues };
}

/** A delivery walk refuses incomplete destination metadata before any outbound request. */
export function listSpoolDestinations(mycoHome: string): MemberRoutingIdentity[] {
  const result = listSpoolDestinationsResult(mycoHome);
  assertCompleteDestinations(result.issues);
  return result.destinations;
}

/** A diagnostic walk reports unavailable destinations alongside readable bindings. */
export function listRoutingEntriesResult(mycoHome: string, bindings: readonly RegistryEntry[], scope?: { serverUrl: string }): { entries: RegistryEntry[]; heldDestinations: BufferedDestinationIssue[] } {
  const selected = (route: MemberRoutingIdentity) => scope === undefined || deploymentUrl(route.serverUrl) === deploymentUrl(scope.serverUrl);
  const entries = new Map(bindings.filter(selected).map((entry) => [routingKey(entry), entry]));
  const { destinations, issues } = listSpoolDestinationsResult(mycoHome);
  for (const route of destinations) {
    if (!selected(route)) continue;
    try {
      if (retirement(route, mycoHome)) { entries.delete(routingKey(route)); continue; }
    } catch {
      entries.delete(routingKey(route));
      issues.push({ key: routingKey(route), reason: 'destination-unavailable' });
      continue;
    }
    if (entries.has(routingKey(route))) continue;
    const entry = routingEntry(route, mycoHome, bindings);
    if (entry !== null) entries.set(routingKey(route), entry);
    else issues.push({ key: routingKey(route), reason: 'membership-unavailable' });
  }
  return { entries: [...entries.values()], heldDestinations: scope === undefined ? issues : issues.filter(issue => issue.key.startsWith(`${deploymentKeyFor(scope.serverUrl)}/`) || issue.key === deploymentKeyFor(scope.serverUrl) || issue.key === 'spool') };
}

/** Buffered destinations survive repository rebindings and remain eligible for helper delivery. */
export function listRoutingEntries(mycoHome: string, bindings: readonly RegistryEntry[] = listRegistryEntries(mycoHome), scope?: { serverUrl: string }): RegistryEntry[] {
  const result = listRoutingEntriesResult(mycoHome, bindings, scope);
  assertCompleteDestinations(result.heldDestinations);
  return result.entries;
}

function assertCompleteDestinations(issues: readonly BufferedDestinationIssue[]): void {
  if (issues.length > 0) throw new Error(`Buffered destination is unavailable: ${issues.map((issue) => `${issue.key} (${issue.reason})`).join(', ')}`);
}

/** An immutable destination is checked and published under one per-file lease. */
export function pinMemberDestination<T>(file: string, destination: T, matches: (held: T, proposed: T) => boolean, label: string): void {
  const lock = `${file}.lock`;
  ensurePrivateFile(lock);
  withFileLockSync(lock, () => {
    const held = readPrivateJson<T>(file);
    if (held.ok) {
      if (!matches(held.value, destination)) throw new Error(`${label} destination mismatch`);
    } else if (held.reason === 'missing') writePrivateFileAtomic(file, `${JSON.stringify(destination)}\n`);
    else throw new Error(`${label} destination is unreadable`);
  });
}

export interface RetiredProject extends MemberRoutingIdentity {
  at: number;
  tokenId: string | null;
}

const ENV_MARKER = /^retired-env-([a-f0-9]{64})\.json$/;

export function retirementPath(route: MemberRoutingIdentity, home: string, environmentId?: string): string {
  const dir = routedSpoolDir(route, home);
  if (environmentId === undefined) return path.join(dir, 'retired.json');
  if (!/^env:[a-f0-9]{64}$/.test(environmentId)) throw new Error('Invalid environment credential identity');
  return path.join(dir, `retired-env-${environmentId.slice('env:'.length)}.json`);
}

/** Delivery consults only its own marker, even in a shared home. */
export function retirement(route: MemberRoutingIdentity, home: string, environmentId?: string): RetiredProject | null {
  const file = retirementPath(route, home, environmentId);
  if (pathIsAbsent(file)) return null;
  assertMemberPathContained(file, home);
  const read = readPrivateJson<RetiredProject>(file, { entry: 'owned-file' });
  if (!read.ok || !Number.isFinite(read.value?.at) || !sameRoutingIdentity(read.value, route)
    || (read.value.tokenId !== null && typeof read.value.tokenId !== 'string')
    || (environmentId === undefined ? read.value.tokenId?.startsWith('env:') : read.value.tokenId !== environmentId)) {
    throw new Error(`Unreadable Project retirement at ${file}`);
  }
  return read.value;
}

/** Reporting, retention and cleanup cover the whole destination. */
export function anyRetirement(route: MemberRoutingIdentity, home: string): boolean {
  if (retirement(route, home)) return true;
  const dir = routedSpoolDir(route, home);
  if (pathIsAbsent(dir)) return false;
  assertMemberPathContained(dir, home);
  return fs.readdirSync(dir).some(name => {
    const match = ENV_MARKER.exec(name);
    return match !== null && retirement(route, home, 'env:' + match[1]) !== null;
  });
}
