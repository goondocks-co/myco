/**
 * The member's provisioned harnesses, their registered binaries, and pending hook trust actions.
 * Helper passes and updates reconcile the harnesses this record names through the installer.
 */
import { deploymentUrl, readDeploymentMembershipResult } from '../member/registry.js';
import { normalizeMemberServerAddress } from '../member/server-url.js';
import { readHookRepairGeneration, updateProvisionRecord, type ProvisionRecord } from '../member/provision-record.js';
import { canonicalFolder } from '../member/settings-folder-paths.js';
export { PROVISION_RECORD, UnreadableProvisionRecordError, provisionRecordPath, readProvisionRecord, readProvisionRecordStrict, recordProvision, type ProvisionRecord } from '../member/provision-record.js';

function retainedProvisionMetadata(record: ProvisionRecord | null, agents: readonly string[]): Pick<ProvisionRecord, 'binaries' | 'pendingTrust' | 'pendingLogout' | 'settingsFolders' | 'excludedSettingsFolders' | 'createdDirectories'> {
  const retain = <V>(entries: Record<string, V> | undefined): Record<string, V> | undefined => entries === undefined ? undefined
    : Object.fromEntries(Object.entries(entries).filter(([id]) => agents.includes(id)));
  return { createdDirectories: retain(record?.createdDirectories), binaries: retain(record?.binaries), pendingTrust: retain(record?.pendingTrust), pendingLogout: retain(record?.pendingLogout), settingsFolders: retain(record?.settingsFolders), excludedSettingsFolders: retain(record?.excludedSettingsFolders) };
}

/** Hold a hook trust action until its report is accepted. */
export function holdHookTrust(mycoHome: string, agent: string, action: string): void {
  updateProvisionRecord(mycoHome, record => {
    if (record === null) throw new Error('Hook repair has no provisioned record');
    const at = Math.max(Date.now(), readHookRepairGeneration(mycoHome) + 1, (record.hookRepairGeneration ?? 0) + 1, ...Object.values(record.pendingTrust ?? {}).map(trust => trust.at + 1));
    if (!Number.isSafeInteger(at)) throw new Error('Hook repair generation is exhausted');
    return { ...record, hookRepairGeneration: at, pendingTrust: { ...record.pendingTrust, [agent]: { action, at } } };
  });
}

/** Accept only the trust actions this report carried; actions from a later repair remain pending. */
export function settleHookTrust(mycoHome: string, reported: ProvisionRecord['pendingTrust']): void {
  updateProvisionRecord(mycoHome, record => {
    if (record === null || reported === undefined || record.pendingTrust === undefined) return;
    const pendingTrust = Object.fromEntries(Object.entries(record.pendingTrust).filter(([id, trust]) => reported[id]?.at !== trust.at));
    if (Object.keys(pendingTrust).length !== Object.keys(record.pendingTrust).length) return { ...record, pendingTrust };
  });
}

/** Retain captured choices, add discovered registrations and prune metadata under the file lease. */
export function reconcileProvisionAgents(mycoHome: string, provision: Pick<ProvisionRecord, 'version' | 'serverUrl'> & { discovered: readonly string[] }, uncapturable: ReadonlySet<string>): ProvisionRecord {
  return updateProvisionRecord(mycoHome, before => {
    const agents = [...new Set([...(before?.agents ?? []).filter(agent => !uncapturable.has(agent) || (before?.pendingLogout?.[agent]?.length ?? 0) > 0), ...provision.discovered])].sort();
    return {
      agents, version: before?.version ?? provision.version, serverUrl: before?.serverUrl ?? provision.serverUrl,
      discoverAgents: before?.discoverAgents,
      ...retainedProvisionMetadata(before, agents),
    };
  }, { strict: true });
}

type FolderLists = Record<string, string[]> | undefined;

/**
 * `lists` with `folder`, a folder's identity (`canonicalFolder`), added to `agent`'s list, or with every spelling of
 * it removed; an emptied list is dropped.
 */
function withFolder(lists: FolderLists, agent: string, folder: string, held: boolean): FolderLists {
  const { [agent]: current = [], ...others } = lists ?? {};
  const kept = current.filter(entry => entry !== folder && canonicalFolder(entry) !== folder);
  const next = held ? [...kept, folder].sort() : kept;
  return next.length === 0 ? others : { ...others, [agent]: next };
}

/**
 * Record that `agent` is set up in `folder` by its identity, under the
 * record lease. A folder the person names is no longer excluded.
 */
export function recordSettingsFolder(mycoHome: string, agent: string, folder: string, opts: { named?: boolean; created?: string[] } = {}): void {
  folder = canonicalFolder(folder);
  updateProvisionRecord(mycoHome, record => {
    if (record === null) return;
    const createdDirectories = opts.created?.reduce((dirs, dir) => withFolder(dirs, agent, canonicalFolder(dir), true), record.createdDirectories) ?? record.createdDirectories;
    const next = { ...record, createdDirectories, settingsFolders: withFolder(record.settingsFolders, agent, folder, true), ...(opts.named ? { excludedSettingsFolders: withFolder(record.excludedSettingsFolders, agent, folder, false) } : {}) };
    return JSON.stringify(next) === JSON.stringify(record) ? undefined : next;
  });
}

/**
 * Stop recording `folder` for `agent` once Myco's entries there are removed, and record that the person retired it,
 * so the home folder scan does not set it up again.
 */
export function forgetSettingsFolder(mycoHome: string, agent: string, folder: string): void {
  folder = canonicalFolder(folder);
  updateProvisionRecord(mycoHome, record => {
    if (record === null) return;
    const next = { ...record, settingsFolders: withFolder(record.settingsFolders, agent, folder, false), excludedSettingsFolders: withFolder(record.excludedSettingsFolders, agent, folder, true) };
    return JSON.stringify(next) === JSON.stringify(record) ? undefined : next;
  });
}

/** Remove an opted-out harness and its registration metadata under the record lease. */
export function forgetProvision(mycoHome: string, agent: string): void {
  updateProvisionRecord(mycoHome, record => {
    if (record === null) return;
    const agents = record.agents.filter((id) => id !== agent);
    return { ...record, agents, removedAgents: [...new Set([...record.removedAgents ?? [], agent])], ...retainedProvisionMetadata(record, agents) };
  });
}

/** Move only the leaving Deployment's provision record to the surviving default. */
export function reconcileProvisionDeployment(mycoHome: string, leavingUrl: string, nextDefault: string | null, unreconciledAgents: readonly string[] = []): void {
  updateProvisionRecord(mycoHome, record => {
    if (record === null) return;
    const [held, leaving] = [record.serverUrl, leavingUrl].map((url) => deploymentUrl(normalizeMemberServerAddress(url)?.origin ?? url));
    const pendingLogout: NonNullable<ProvisionRecord['pendingLogout']> = Object.fromEntries(Object.entries(record.pendingLogout ?? {}).flatMap(([agent, urls]) => {
      const kept = urls.filter(url => url !== leaving || unreconciledAgents.includes(agent));
      return kept.length === 0 ? [] : [[agent, kept]];
    }));
    for (const agent of record.agents) if (unreconciledAgents.includes(agent)) pendingLogout[agent] = [...new Set([...pendingLogout[agent] ?? [], leaving])].sort();
    const retrying = Object.values(record.pendingLogout ?? {}).some(urls => urls.includes(leaving));
    if (held !== leaving && !(retrying && readDeploymentMembershipResult(held, mycoHome).status === 'missing')) {
      if (JSON.stringify(record.pendingLogout ?? {}) !== JSON.stringify(pendingLogout)) return { ...record, pendingLogout };
      return;
    }
    if (nextDefault !== null) {
      return { ...record, serverUrl: nextDefault, pendingLogout };
    }
    const agents = record.agents.filter(agent => agent in pendingLogout);
    return agents.length === 0 ? null : { ...record, agents, ...retainedProvisionMetadata({ ...record, pendingLogout }, agents) };
  });
}
