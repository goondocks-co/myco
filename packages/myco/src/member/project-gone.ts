import fs from 'node:fs';
import { clearLeft, clearPendingImport, foldersAwaitingProject, dropJoinRequest, markLeft, rootKeyFor, rootKeysFor } from './auto-join.js';
import type { EndedConnection } from './left-behind.js';
import { forgetConnectRoot } from './machine-settings.js';
import { deploymentUrl, disconnectRootBindings, listRegistryEntriesResult, readRegistryEntryResult, withRegistryLock, writeRegistryEntry, type RegistryEntry } from './registry.js';
import { memberRoutingIdentity, retirement, retirementPath, sameRoutingIdentity, type MemberRoutingIdentity } from './routing.js';
import { writePrivateFileAtomic } from './store.js';

interface RetirementOptions {
  mycoHome: string;
  at: number;
  root?: string;
  joinedAt?: number;
  tokenId: string | null;
  onRetired?: () => void;
}

/** A durable stop precedes binding changes. Replaying a stop never creates one. */
export function retireProject(route: MemberRoutingIdentity, opts: RetirementOptions): boolean {
  const { mycoHome: home, at, tokenId, root } = opts;
  return withRegistryLock(() => {
    const sandbox = tokenId?.startsWith('env:') ? tokenId : undefined;
    const held = retirement(route, home, sandbox);
    const registry = sandbox ? null : listRegistryEntriesResult(home);
    const entries = registry?.entries.filter(entry => sameRoutingIdentity(entry, route)) ?? [];
    if (!held) {
      if (!opts.onRetired) return false;
      if (registry && entries.length === 0) {
        if (!registry.readable || registry.unavailableEntries || registry.conflicts?.length) return false;
      } else if (registry) {
        const current = root && readRegistryEntryResult(root, home);
        if (!current || current.status !== 'present' || !sameRoutingIdentity(current.entry, route)
          || current.entry.joinedAt !== opts.joinedAt) return false;
      }
      writePrivateFileAtomic(retirementPath(route, home, sandbox), JSON.stringify({ ...memberRoutingIdentity(route), at, tokenId }));
      opts.onRetired();
    }
    if (!registry) return true;
    if (!registry.readable) throw new Error('Cannot finish Project retirement while the registry is unreadable');
    for (const entry of entries) {
      markLeft(rootKeyFor(entry.root, home), home, held?.at ?? at, { locked: true, explicitJoinOnly: true, projectGone: true,
        repository: { root: entry.displayRoot ?? entry.root, ...memberRoutingIdentity(route) } });
    }
    for (const entry of entries) {
      for (const key of rootKeysFor(entry.root, home)) {
        forgetConnectRoot(entry.serverUrl, key, home);
        clearPendingImport(key, home, entry);
        dropJoinRequest(key, home, entry.serverUrl);
      }
    }
    for (const entry of entries) disconnectRootBindings(entry.root, home, deploymentUrl(entry.serverUrl));
    return true;
  }, home);
}

export function resumeRetirement(route: MemberRoutingIdentity, home: string, environmentId?: string): boolean {
  const held = retirement(route, home, environmentId);
  if (!held) return false;
  return held.tokenId?.startsWith('env:') || retireProject(route, { at: held.at, tokenId: held.tokenId, mycoHome: home });
}

/** What sends the capture kept for a Project this person is not in, once they are added: work in a folder waiting for that Project, else a join by hand. */
export function keptCaptureNext(route: MemberRoutingIdentity, home: string): string {
  const waits = foldersAwaitingProject(home).find(folder => sameRoutingIdentity(folder, route) && fs.existsSync(folder.root));
  return waits !== undefined ? `Once an administrator adds you, what is kept is sent the next time an agent works in ${waits.root}.`
    : 'Once an administrator adds you, run `myco member join` in its folder to connect it again and send what is kept.';
}

/** Publish the granted binding and lift its local opt-outs in the same registry transaction. Answers the connections to other Deployments it replaced. */
export function connectProject(entry: RegistryEntry, opts: { mycoHome: string; locked?: boolean; resolveConflict?: boolean }): EndedConnection[] {
  const home = opts.mycoHome;
  const connect = () => {
    const replaced = writeRegistryEntry(entry, { ...opts, locked: true });
    clearLeft(rootKeyFor(entry.root, home), home);
    clearRegistryRetirement(entry, home);
    return replaced;
  };
  return opts.locked ? connect() : withRegistryLock(connect, home);
}

function clearRegistryRetirement(route: MemberRoutingIdentity, home: string): void {
  if (!retirement(route, home)) return;
  fs.rmSync(retirementPath(route, home) + '.noticed', { force: true });
  fs.unlinkSync(retirementPath(route, home));
}
