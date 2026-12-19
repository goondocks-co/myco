import fs from 'node:fs';
import { clearPendingImport, dropJoinRequest, markLeft, rootKeyFor, rootKeysFor } from './auto-join.js';
import { forgetConnectRoot } from './machine-settings.js';
import { deploymentUrl, disconnectRootBindings, listRegistryEntriesResult, readRegistryEntryResult, withRegistryLock } from './registry.js';
import { memberRoutingIdentity, retirement, retirementPath, sameRoutingIdentity, type MemberRoutingIdentity } from './routing.js';
import { writePrivateFileAtomic } from './store.js';

interface RetirementOptions {
  mycoHome: string;
  at: number;
  root?: string;
  tokenId: string | null;
  onRetired?: () => void;
}

/** A durable stop precedes binding changes. Replaying a stop never creates one. */
export function retireProject(route: MemberRoutingIdentity, opts: RetirementOptions): boolean {
  const { mycoHome: home, at, tokenId, root } = opts;
  return withRegistryLock(() => {
    const sandbox = tokenId?.startsWith('env:') ? tokenId : undefined;
    const held = retirement(route, home, sandbox);
    if (!held) {
      if (!opts.onRetired) return false;
      if (!sandbox) {
        const current = root && readRegistryEntryResult(root, home);
        if (!current || current.status !== 'present' || !sameRoutingIdentity(current.entry, route)) return false;
      }
      writePrivateFileAtomic(retirementPath(route, home), JSON.stringify({ ...memberRoutingIdentity(route), at, tokenId }));
      opts.onRetired();
    }
    if (sandbox || held?.tokenId?.startsWith('env:')) return true;
    const registry = listRegistryEntriesResult(home);
    if (!registry.readable) throw new Error('Cannot finish Project retirement while the registry is unreadable');
    const entries = registry.entries.filter(entry => sameRoutingIdentity(entry, route));
    for (const entry of entries) {
      markLeft(rootKeyFor(entry.root, home), home, held?.at ?? at, { locked: true, explicitJoinOnly: true,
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

/** Only explicit, validated joins may lift a stop. Caller holds the registry lock. */
export function reconnectProject(route: MemberRoutingIdentity, home: string): void {
  if (!retirement(route, home)) return;
  fs.rmSync(retirementPath(route, home) + '.noticed', { force: true });
  fs.unlinkSync(retirementPath(route, home));
}
