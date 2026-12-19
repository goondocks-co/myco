/**
 * The member's provisioned harnesses, their registered binaries, and pending hook trust actions.
 * Helper passes and updates reconcile the harnesses this record names through the installer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { withFileLockSync } from '@myco/utils/lifecycle-lock.js';
import { readPrivateJson, writePrivateFileAtomic } from './store.js';
import { atomicWriteFileSync } from '@myco/utils/atomic-write.js';

/** The record, under the member home. */
export const PROVISION_RECORD = path.join('member', 'provisioned.json');

export interface ProvisionRecord {
  /** The build that last provisioned. */
  version: string;
  /** The Deployment the agents were provisioned for. */
  serverUrl: string;
  /** The agents provisioning set up, by manifest name. */
  agents: string[];
  /** Explicit removals suppress automatic terminal replacement until the agent is provisioned again. */
  removedAgents?: string[];
  /** Empty settings directories eligible for removal, by agent. */
  createdDirectories?: Record<string, string[]>;
  /** Ordinary refresh may recover surviving registrations unless the user explicitly chose no agents. */
  discoverAgents?: boolean;
  /** The binary each harness's last successful registration names. */
  binaries?: Record<string, string>;
  /** Hook trust actions waiting to reach the Deployment. */
  pendingTrust?: Record<string, { action: string; at: number }>;
  /** The last issued hook repair generation, retained after acknowledgement. */
  hookRepairGeneration?: number;
  /** Each agent's Deployments awaiting configuration logout reconciliation. */
  pendingLogout?: Record<string, string[]>;
  /** Each agent's extra settings folders and exclusive homes, by absolute path. */
  settingsFolders?: Record<string, string[]>;
  /** Each agent's settings folders the person retired, which the home folder scan does not set up again. */
  excludedSettingsFolders?: Record<string, string[]>;
  at: number;
}

export function provisionRecordPath(mycoHome: string): string {
  return path.join(mycoHome, PROVISION_RECORD);
}

const hookRepairGenerationPath = (mycoHome: string): string => path.join(mycoHome, 'member', 'hook-repair-generation.json');

/** The durable issued generation remains authoritative after partial record publication or logout. */
export function readHookRepairGeneration(mycoHome: string): number {
  const read = readPrivateJson<{ generation: number }>(hookRepairGenerationPath(mycoHome));
  if (!read.ok) {
    if (read.reason === 'missing') return 0;
    throw new Error('Hook repair generation is unavailable');
  }
  if (!Number.isSafeInteger(read.value?.generation) || read.value.generation < 0) throw new Error('Hook repair generation is invalid');
  return read.value.generation;
}

function retainHookRepairGeneration(mycoHome: string, ...records: Array<Pick<ProvisionRecord, 'hookRepairGeneration' | 'pendingTrust'> | null>): number {
  const held = readHookRepairGeneration(mycoHome);
  const generation = Math.max(held, ...records.flatMap(record => record === null ? [] : [record.hookRepairGeneration ?? 0, ...Object.values(record.pendingTrust ?? {}).map(trust => trust.at)]));
  if (!Number.isSafeInteger(generation) || generation < 0) throw new Error('Hook repair generation is invalid');
  if (generation > held) writePrivateFileAtomic(hookRepairGenerationPath(mycoHome), JSON.stringify({ generation }));
  return generation;
}

export class UnreadableProvisionRecordError extends Error {
  constructor(mycoHome: string, options?: ErrorOptions) {
    super(`Myco's agent setup record at ${provisionRecordPath(mycoHome)} could not be read. Restore it from a backup or delete it, then run myco member provision --refresh.`, options);
  }
}

/** Missing records are distinct from existing records that cannot be read. */
export function readProvisionRecordStrict(mycoHome: string): ProvisionRecord | null {
  const record = readProvisionRecordFile(mycoHome, true);
  if (record === null && fs.existsSync(provisionRecordPath(mycoHome))) throw new UnreadableProvisionRecordError(mycoHome);
  return record;
}

/** The record, or null where none is written or it cannot be read as one. */
export function readProvisionRecord(mycoHome: string): ProvisionRecord | null {
  return readProvisionRecordFile(mycoHome, false);
}

function readProvisionRecordFile(mycoHome: string, strict: boolean): ProvisionRecord | null {
  try {
    const value = JSON.parse(fs.readFileSync(provisionRecordPath(mycoHome), 'utf8')) as Partial<ProvisionRecord>;
    if (typeof value.version !== 'string' || typeof value.serverUrl !== 'string' || !Array.isArray(value.agents)) return null;
    if (strict && (!value.agents.every(agent => typeof agent === 'string')
      || (value.binaries !== undefined && (value.binaries === null || typeof value.binaries !== 'object' || Array.isArray(value.binaries) || !Object.values(value.binaries).every(binary => typeof binary === 'string')))
      || (value.pendingTrust !== undefined && (value.pendingTrust === null || typeof value.pendingTrust !== 'object' || Array.isArray(value.pendingTrust) || !Object.values(value.pendingTrust).every(trust => trust !== null && typeof trust === 'object' && typeof trust.action === 'string' && Number.isFinite(trust.at)))))) return null;
    if (value.hookRepairGeneration !== undefined && (!Number.isSafeInteger(value.hookRepairGeneration) || value.hookRepairGeneration < 0)) return null;
    const binaries = value.binaries !== null && typeof value.binaries === 'object' && !Array.isArray(value.binaries)
      ? Object.fromEntries(Object.entries(value.binaries).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : undefined;
    const pendingTrust = value.pendingTrust !== null && typeof value.pendingTrust === 'object' && !Array.isArray(value.pendingTrust)
      ? Object.fromEntries(Object.entries(value.pendingTrust).filter(([, trust]) => trust !== null && typeof trust === 'object' && typeof trust.action === 'string' && Number.isFinite(trust.at))) : undefined;
    const entries = value.pendingLogout !== null && typeof value.pendingLogout === 'object' && !Array.isArray(value.pendingLogout) ? Object.entries(value.pendingLogout) : null;
    const valid = (entry: [string, unknown]): entry is [string, string[]] => Array.isArray(entry[1]) && entry[1].every(url => typeof url === 'string');
    if (strict && value.pendingLogout !== undefined && (entries === null || !entries.every(valid))) return null;
    const pendingLogout = entries === null ? undefined : Object.fromEntries(entries.filter(valid));
    const removedAgents = Array.isArray(value.removedAgents) && value.removedAgents.every(id => typeof id === 'string') ? value.removedAgents : undefined;
    const created = value.createdDirectories && typeof value.createdDirectories === 'object' && !Array.isArray(value.createdDirectories) ? Object.entries(value.createdDirectories) : null;
    if (strict && ((value.removedAgents !== undefined && !removedAgents) || (value.createdDirectories !== undefined && !created?.every(valid)))) return null;
    const createdDirectories = created ? Object.fromEntries(created.filter(valid)) : undefined;
    const folderEntries = value.settingsFolders !== null && typeof value.settingsFolders === 'object' && !Array.isArray(value.settingsFolders) ? Object.entries(value.settingsFolders) : null;
    if (strict && value.settingsFolders !== undefined && (folderEntries === null || !folderEntries.every(valid))) return null;
    const settingsFolders = folderEntries === null ? undefined : Object.fromEntries(folderEntries.filter(valid));
    const excludedEntries = value.excludedSettingsFolders !== null && typeof value.excludedSettingsFolders === 'object' && !Array.isArray(value.excludedSettingsFolders) ? Object.entries(value.excludedSettingsFolders) : null;
    if (strict && value.excludedSettingsFolders !== undefined && (excludedEntries === null || !excludedEntries.every(valid))) return null;
    const excludedSettingsFolders = excludedEntries === null ? undefined : Object.fromEntries(excludedEntries.filter(valid));
    return { version: value.version, serverUrl: value.serverUrl, ...(removedAgents && { removedAgents }), ...(createdDirectories && { createdDirectories }), agents: value.agents.filter((a): a is string => typeof a === 'string'), ...(value.discoverAgents === false ? { discoverAgents: false } : {}), ...(binaries === undefined ? {} : { binaries }), ...(value.hookRepairGeneration === undefined ? {} : { hookRepairGeneration: value.hookRepairGeneration }), ...(pendingTrust === undefined ? {} : { pendingTrust }), ...(pendingLogout === undefined ? {} : { pendingLogout }), ...(settingsFolders === undefined ? {} : { settingsFolders }), ...(excludedSettingsFolders === undefined ? {} : { excludedSettingsFolders }), at: Number(value.at ?? 0) };
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw new UnreadableProvisionRecordError(mycoHome, { cause: error });
    return null;
  }
}

/** Record `agents` as provisioned for `serverUrl` by `version`, beside every harness recorded before. */
export function recordProvision(mycoHome: string, record: Omit<ProvisionRecord, 'at'> & { at?: number }, opts: { replace?: boolean } = {}): ProvisionRecord {
  return withProvisionLock(mycoHome, () => writeProvisionRecord(mycoHome, record, opts));
}

function withProvisionLock<T>(mycoHome: string, fn: () => T): T {
  fs.mkdirSync(path.dirname(provisionRecordPath(mycoHome)), { recursive: true, mode: 0o700 });
  return withFileLockSync(`${provisionRecordPath(mycoHome)}.lock`, fn);
}

function writeProvisionRecord(mycoHome: string, record: Omit<ProvisionRecord, 'at'> & { at?: number }, opts: { replace?: boolean } = {}): ProvisionRecord {
  const before = readProvisionRecordStrict(mycoHome);
  const generation = retainHookRepairGeneration(mycoHome, before, record);
  const kept = !opts.replace && before !== null ? before.agents : [];
  const binaries = { ...(!opts.replace && before !== null ? before.binaries : {}), ...record.binaries };
  const pendingTrust = record.pendingTrust ?? (!opts.replace && before !== null ? before.pendingTrust : undefined);
  const pendingLogout = record.pendingLogout ?? (!opts.replace && before !== null ? before.pendingLogout : undefined);
  const discoverAgents = record.discoverAgents ?? (record.agents.length > 0 ? true : !opts.replace ? before?.discoverAgents : undefined);
  const settingsFolders = Object.fromEntries(Object.entries(record.settingsFolders ?? (!opts.replace && before !== null ? before.settingsFolders : undefined) ?? {}).filter(([, folders]) => folders.length > 0));
  const excludedSettingsFolders = Object.fromEntries(Object.entries(record.excludedSettingsFolders ?? (!opts.replace && before !== null ? before.excludedSettingsFolders : undefined) ?? {}).filter(([, folders]) => folders.length > 0));
  const removedAgents = (record.removedAgents ?? before?.removedAgents ?? []).filter(id => !record.agents.includes(id));
  const createdDirectories = record.createdDirectories ?? before?.createdDirectories;
  const next: ProvisionRecord = { ...(removedAgents.length && { removedAgents }), ...(createdDirectories && Object.keys(createdDirectories).length && { createdDirectories }), ...(generation === 0 ? {} : { hookRepairGeneration: generation }), version: record.version, serverUrl: record.serverUrl, agents: [...new Set([...kept, ...record.agents])].sort(), ...(discoverAgents === false ? { discoverAgents: false } : {}), ...(Object.keys(binaries).length === 0 ? {} : { binaries }), ...(pendingTrust === undefined ? {} : { pendingTrust }), ...(pendingLogout === undefined || Object.keys(pendingLogout).length === 0 ? {} : { pendingLogout }), ...(Object.keys(settingsFolders).length === 0 ? {} : { settingsFolders }), ...(Object.keys(excludedSettingsFolders).length === 0 ? {} : { excludedSettingsFolders }), at: record.at ?? Date.now() };
  if (record.at === undefined && before !== null && JSON.stringify(before.removedAgents) === JSON.stringify(next.removedAgents) && JSON.stringify(before.createdDirectories) === JSON.stringify(next.createdDirectories) && before.version === next.version && before.serverUrl === next.serverUrl && before.discoverAgents === next.discoverAgents && before.hookRepairGeneration === next.hookRepairGeneration && JSON.stringify(before.agents) === JSON.stringify(next.agents) && JSON.stringify(before.binaries) === JSON.stringify(next.binaries) && JSON.stringify(before.pendingTrust) === JSON.stringify(next.pendingTrust) && JSON.stringify(before.pendingLogout) === JSON.stringify(next.pendingLogout) && JSON.stringify(before.settingsFolders) === JSON.stringify(next.settingsFolders) && JSON.stringify(before.excludedSettingsFolders) === JSON.stringify(next.excludedSettingsFolders)) return before;
  fs.mkdirSync(path.dirname(provisionRecordPath(mycoHome)), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(provisionRecordPath(mycoHome), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

type ProvisionUpdate = Omit<ProvisionRecord, 'at'> & { at?: number };

export function updateProvisionRecord(mycoHome: string, update: (record: ProvisionRecord | null) => ProvisionUpdate, opts?: { strict?: boolean }): ProvisionRecord;
export function updateProvisionRecord(mycoHome: string, update: (record: ProvisionRecord | null) => ProvisionUpdate | null | undefined, opts?: { strict?: boolean }): ProvisionRecord | null;
/** Apply fresh record changes, deletion or no change under the record lease. */
export function updateProvisionRecord(mycoHome: string, update: (record: ProvisionRecord | null) => ProvisionUpdate | null | undefined, opts: { strict?: boolean } = {}): ProvisionRecord | null {
  return withProvisionLock(mycoHome, () => {
    const before = readProvisionRecordStrict(mycoHome);
    const next = update(before);
    if (next === undefined) return before;
    if (next === null) {
      retainHookRepairGeneration(mycoHome, before);
      fs.rmSync(provisionRecordPath(mycoHome), { force: true });
      return null;
    }
    return writeProvisionRecord(mycoHome, next, { replace: true });
  });
}

/** Clear a joined Deployment's pending logouts under the provision record lease. */
export function clearJoinedProvisionLogouts(mycoHome: string, serverUrl: string): void {
  if (!fs.existsSync(provisionRecordPath(mycoHome))) return;
  try { updateProvisionRecord(mycoHome, record => {
    if (record?.pendingLogout === undefined) return;
    const pendingLogout = Object.fromEntries(Object.entries(record.pendingLogout).flatMap(([agent, urls]) => {
      const kept = urls.filter(url => url !== serverUrl);
      return kept.length === 0 ? [] : [[agent, kept]];
    }));
    if (JSON.stringify(pendingLogout) !== JSON.stringify(record.pendingLogout)) return { ...record, pendingLogout };
  }); } catch (error) {
    process.stderr.write(`myco: joined ${serverUrl}; agent logout reconciliation remains pending: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}
