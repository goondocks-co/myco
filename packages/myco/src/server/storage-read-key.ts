import { confirm, password } from '@inquirer/prompts';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import { atomicWriteFileSync, syncDirectoryForDurability } from '@myco/utils/atomic-write.js';
import { approximateDuration, decimalBytes } from '@myco/utils/quantities.js';
import { cloudflareOperation } from './cloudflare-operation.js';
import { deploymentRecordPath, missingDeploymentRecordMessage, readDeploymentRecord, type CloudflareFetch } from './cloudflare.js';
import { r2ErrorText, r2StorageHeaders, r2StorageUrl, sameR2Target, R2_FETCH_OPTIONS, storageKeyRefusal, RESTORE_STORAGE_PERMISSION, STAGED_RESTORE_KEY_GUIDANCE, STORAGE_KEY_COMMAND, type R2Target, type StorageKeyPurpose, type StorageKey } from './cloudflare-r2.js';

const KEY_PART_LIMIT = 4096;
const VALIDATION_TIMEOUT_MS = 60_000;
const accessKeyId = z.string().min(1).max(KEY_PART_LIMIT).regex(/^[a-z0-9]+$/i);
const secretAccessKey = z.string().min(1).max(KEY_PART_LIMIT).regex(/^[\x21-\x7e]+$/);
const credentialsSchema = z.object({ accessKeyId, secretAccessKey });
const storedKeySchema = credentialsSchema.extend({ accountId: z.string().min(1), bucketName: z.string().min(1) });

type KeyObservation =
  | { state: 'ready'; key: StorageKey }
  | { state: 'missing' | 'unreadable' | 'mismatch' };

const keyPath = (mycoHome?: string): string => path.join(path.dirname(deploymentRecordPath(mycoHome)), 'storage-read-key.json');

function observeKey(target: R2Target, file: string): KeyObservation {
  try {
    const parsed = storedKeySchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (!parsed.success) return { state: 'unreadable' };
    const key = parsed.data;
    return sameR2Target(key, target)
      ? { state: 'ready', key } : { state: 'mismatch' };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

const addKey = `Run \`${STORAGE_KEY_COMMAND}\` to set a storage read key for this Deployment.`;
const keyIssue = {
  mismatch: 'The stored key belongs to a different Cloudflare account or bucket.',
  unreadable: 'The stored key could not be read.',
} as const;

export function storageReadKeyStatus(target: R2Target, mycoHome?: string): string {
  const { state } = observeKey(target, keyPath(mycoHome));
  if (state === 'ready') return 'Storage read key: held on this machine for this Deployment.';
  if (state === 'missing') return 'Storage read key: absent on this machine.';
  return `Storage read key: ${keyIssue[state]} ${addKey}`;
}

export class StorageKeyCancelled extends Error {
  constructor(guidance = '', label = 'storage read key') {
    super(`Cancelled. No ${label} was saved.${guidance}`);
    this.name = 'StorageKeyCancelled';
  }
}

function cancelledRestoreKey(): StorageKeyCancelled {
  return new StorageKeyCancelled(' The restore stopped before copying stored objects. Run the same command again to be asked for a storage key.', 'storage key');
}

type KeyInput = Readable & { isTTY?: boolean };

async function readStorageKey(input: KeyInput = process.stdin): Promise<unknown> {
  if (input.isTTY) {
    const ask = (part: string) => password({ message: `Cloudflare ${part} (input hidden):`, mask: true, toggleMask: false }, { input });
    return { accessKeyId: await ask('Access Key ID'), secretAccessKey: await ask('Secret Access Key') };
  }
  let value = '';
  for await (const chunk of input) {
    value += String(chunk);
    if (value.length > 2 * (KEY_PART_LIMIT + 2)) return null;
  }
  const lines = value.replace(/\r?\n$/, '').split(/\r?\n/);
  return lines.length === 2 ? { accessKeyId: lines[0], secretAccessKey: lines[1] } : null;
}

interface InstallStorageKeyOptions {
  mycoHome?: string;
  fetch?: CloudflareFetch;
  report?: (line: string) => void;
  input?: KeyInput;
  readKey?: () => Promise<unknown>;
  expectedTarget?: R2Target;
}

export const installStorageReadKey = cloudflareOperation(async (options: InstallStorageKeyOptions): Promise<StorageKey> => {
  const record = readDeploymentRecord(options.mycoHome);
  if (record === null) throw new Error(missingDeploymentRecordMessage(options.mycoHome));
  if (options.expectedTarget !== undefined && !sameR2Target(record, options.expectedTarget)) {
    throw new Error('The Cloudflare Deployment record changed. No storage read key was saved. Restart the backup to use the current record.');
  }
  const report = options.report ?? console.log;
  storageKeyInstructions(record, 'backup', report);
  const key = await validateStorageKey(record, 'backup', options, addKey);
  try { atomicWriteFileSync(keyPath(options.mycoHome), JSON.stringify(key) + '\n', { mode: 0o600, durable: true }); }
  catch { throw new Error(`The storage read key could not be saved on this machine. ${addKey}`); }
  report('Storage read key saved on this machine.');
  return key;
});

function storageKeyInstructions(target: R2Target, purpose: StorageKeyPurpose, report: (line: string) => void): void {
  const permission = purpose === 'backup' ? 'Object Read only' : RESTORE_STORAGE_PERMISSION;
  report(`Sign in to the Cloudflare account that holds this Deployment (${target.accountId}). In its dashboard, open R2 → Manage API tokens → Create Account API token.`);
  report(`Choose ${permission} and apply it only to the ${target.bucketName} bucket. Copy the Access Key ID and Secret Access Key.`);
  report('Each Deployment needs its own key: one made in another Cloudflare account or for another bucket is refused.');
}

async function validateStorageKey(
  target: R2Target, purpose: StorageKeyPurpose, options: Pick<InstallStorageKeyOptions, 'input' | 'readKey' | 'fetch'>, guidance: string,
): Promise<StorageKey> {
  const label = purpose === 'backup' ? 'storage read key' : 'storage key';
  const url = r2StorageUrl(target);
  url.search = 'list-type=2&max-keys=1';

  let input: unknown;
  try { input = await (options.readKey ?? (() => readStorageKey(options.input)))(); }
  catch (error) {
    if (error instanceof Error && error.name === 'ExitPromptError') {
      throw purpose === 'restore' ? cancelledRestoreKey() : new StorageKeyCancelled();
    }
    throw new Error(`The ${label} could not be read. No key was saved. ${guidance}`);
  }
  const parsed = credentialsSchema.safeParse(input);
  if (!parsed.success) {
    const instructions = purpose === 'backup' ? 'pipe them as two lines' : 'supply them as two lines with --storage-key-from <file>';
    throw new Error(`No ${label} was saved. Enter the Access Key ID and Secret Access Key in the hidden prompts or ${instructions}. ${guidance}`);
  }

  const key = { accountId: target.accountId, bucketName: target.bucketName, ...parsed.data };
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url.href, {
      ...R2_FETCH_OPTIONS, method: 'GET', signal: AbortSignal.timeout(VALIDATION_TIMEOUT_MS), headers: r2StorageHeaders(key, 'GET', url),
    });
  } catch {
    throw new Error(`Cloudflare did not answer the ${label} check. No key was saved. ${guidance}`);
  }
  if (response.status === 401 || response.status === 403) {
    const errorText = response.body === null ? '' : await r2ErrorText(response.body);
    throw new Error(storageKeyRefusal(response.status, errorText, purpose, target.bucketName));
  }
  await response.body?.cancel();
  if (response.status !== 200) throw new Error(`Cloudflare could not verify the ${label} (HTTP ${response.status}). No key was saved. ${guidance}`);
  return key;
}

export interface StorageKeyPrompt {
  isTTY: boolean;
  confirm: () => Promise<boolean>;
  readKey?: () => Promise<unknown>;
}

export async function backupStorageReadKey(
  target: R2Target, options: InstallStorageKeyOptions & { storageKeyPrompt?: StorageKeyPrompt },
): Promise<StorageKey | undefined> {
  const held = observeKey(target, keyPath(options.mycoHome));
  if (held.state === 'ready') return held.key;
  const report = options.report ?? console.log;
  const issue = held.state === 'missing' ? '' : `${keyIssue[held.state]} `;
  const prompt = options.storageKeyPrompt ?? storageKeyPrompt('Add a storage read key now?');
  if (!prompt.isTTY) {
    report(`${issue}The backup will use Cloudflare’s rate-limited route for stored objects. ${addKey}`);
    return undefined;
  }
  if (issue) report(issue + addKey);
  report('A storage read key lets this backup read objects directly from the Deployment’s bucket.');
  report('Without the key, this backup copies about 200 stored objects a minute over Cloudflare’s rate-limited route.');
  try {
    if (!await prompt.confirm()) return undefined;
    return await installStorageReadKey({ ...options, expectedTarget: target, readKey: prompt.readKey });
  } catch (error) {
    const guidance = ' The backup did not start. Run the same backup command again and answer no to use the slower route.';
    if (error instanceof Error && (error instanceof StorageKeyCancelled || error.name === 'ExitPromptError')) {
      throw new StorageKeyCancelled(guidance);
    }
    throw new Error(`${error instanceof Error ? error.message : String(error)}${guidance}`, { cause: error });
  }
}

function storageKeyPrompt(message: string): StorageKeyPrompt {
  return { isTTY: process.stdin.isTTY === true, confirm: () => confirm({ message, default: false }) };
}

const RESTORE_KEY_GUIDANCE = 'Run the same restore command again with a working storage key.';
const restoreKeyDirectory = (root: string): string => path.join(root, 'recovery-storage-key');
const STAGED_KEY_FILE = 'key.json';

export function reportStagedRestoreKey(root: string, report: (line: string) => void): void {
  const stagedFile = path.join(restoreKeyDirectory(root), STAGED_KEY_FILE);
  if (fs.existsSync(stagedFile)) {
    report(`The restore storage key is still staged on this machine at ${stagedFile}. Rerun without --storage-key-from to reuse it without asking. Deleting the file discards the staged key. The next run asks again on a terminal, and without a key it stops before copying unless ${SLOW_OBJECT_COPY_FLAG} is passed.`);
  }
}

/**
 * Restore copy rates on each route, for estimates. The management route was measured at about 60 objects a minute on a
 * hosted restore: each object takes an existence read, an upload and a verifying read, spaced under the account's R2
 * REST quota. The storage route has been measured only for backups, at about 66 objects a second with 16 reads in
 * flight and one request per object; a restore makes three requests per object, so it is estimated at a third of that.
 */
export const RESTORE_OBJECTS_PER_MINUTE = { management: 60, storage: 1_300 } as const;
export const SLOW_OBJECT_COPY_FLAG = '--slow-object-copy';

export interface RestoreObjectTotals { count: number; bytes: number }

function copyEstimate(objects: RestoreObjectTotals, route: keyof typeof RESTORE_OBJECTS_PER_MINUTE): string {
  return approximateDuration(objects.count / RESTORE_OBJECTS_PER_MINUTE[route] * 60_000);
}

/** Why a restore without a storage key stopped, and the two ways to continue. */
export class SlowObjectCopyRefused extends Error {
  constructor(target: R2Target, objects: RestoreObjectTotals) {
    super([
      `The restore stopped before copying stored objects: over Cloudflare’s rate-limited route, ${objects.count} stored objects would take ${copyEstimate(objects, 'management')} (estimate). Nothing was lost. Run the same command again with one of:`,
      `  --storage-key-from <file>: a file holding an R2 API token’s Access Key ID on its first line and its Secret Access Key on its second. `
        + `Make the token in the Cloudflare dashboard of account ${target.accountId}: R2 → Manage API tokens → Create Account API token, choose ${RESTORE_STORAGE_PERMISSION}, and apply it only to the ${target.bucketName} bucket. `
        + `Estimated copy time with it: ${copyEstimate(objects, 'storage')}.`,
      `  ${SLOW_OBJECT_COPY_FLAG}: accept the rate-limited route.`,
    ].join('\n'));
    this.name = 'SlowObjectCopyRefused';
  }
}

/**
 * The storage key this restore copies objects with, or undefined for the rate-limited route. The estimate for both
 * routes is reported first; the rate-limited route is taken only when the caller accepts it explicitly.
 */
export async function restoreStorageKey(
  target: R2Target, root: string, options: Pick<InstallStorageKeyOptions, 'report' | 'fetch'> & {
    objects: RestoreObjectTotals; acceptSlowCopy?: boolean; storageKeyFile?: string; storageKeyPrompt?: StorageKeyPrompt;
  },
): Promise<StorageKey | undefined> {
  const report = options.report ?? console.log;
  const { objects } = options;
  if (objects.count === 0) {
    report('The backup holds no stored objects to copy.');
    return undefined;
  }
  report(`Stored objects to copy: ${objects.count} (${decimalBytes(objects.bytes)}). Estimated copy time: ${copyEstimate(objects, 'storage')} with a storage key, `
    + `${copyEstimate(objects, 'management')} over Cloudflare’s rate-limited route.`);
  const directory = restoreKeyDirectory(root);
  const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (entry !== undefined && !entry.isDirectory()) throw new Error('The restore storage key directory must be a directory.');
  const stagedFile = path.join(directory, STAGED_KEY_FILE);
  const acquire = async (readKey?: () => Promise<unknown>): Promise<StorageKey> => {
    const key = await validateStorageKey(target, 'restore', { fetch: options.fetch, readKey }, RESTORE_KEY_GUIDANCE);
    try {
      if (entry === undefined) {
        fs.mkdirSync(directory, { mode: 0o700 });
        syncDirectoryForDurability(root);
      }
      atomicWriteFileSync(stagedFile, JSON.stringify(key) + '\n', { mode: 0o600, durable: true });
    }
    catch { throw new Error(`The restore storage key could not be saved on this machine. ${RESTORE_KEY_GUIDANCE}`); }
    return key;
  };

  const inputFile = options.storageKeyFile;
  if (inputFile !== undefined) {
    if (fs.existsSync(inputFile) && fs.realpathSync(inputFile) === path.join(fs.realpathSync(root), path.basename(directory), STAGED_KEY_FILE)) {
      throw new Error('The --storage-key-from file must be separate from the staged storage key. Omit the flag to reuse the staged key.');
    }
    return acquire(() => readStorageKey(fs.createReadStream(inputFile)));
  }

  const held = observeKey(target, stagedFile);
  if (held.state === 'ready') return held.key;
  if (held.state !== 'missing') throw new Error(`${keyIssue[held.state]} ${STAGED_RESTORE_KEY_GUIDANCE}`);

  if (options.acceptSlowCopy) {
    report('The restore will use Cloudflare’s rate-limited route for stored objects. Pass --storage-key-from <file> to write directly to the new bucket.');
    return undefined;
  }
  const prompt = options.storageKeyPrompt ?? storageKeyPrompt('Use a storage key for this restore?');
  if (prompt.isTTY) {
    report('A storage key lets this restore write objects directly to the new bucket.');
    report(`Without the key, this restore copies about ${RESTORE_OBJECTS_PER_MINUTE.management} stored objects a minute over Cloudflare’s rate-limited route, and stops unless ${SLOW_OBJECT_COPY_FLAG} is passed.`);
    storageKeyInstructions(target, 'restore', report);
    let accepted: boolean;
    try { accepted = await prompt.confirm(); }
    catch (error) {
      if (error instanceof Error && error.name === 'ExitPromptError') throw cancelledRestoreKey();
      throw error;
    }
    if (accepted) return acquire(prompt.readKey);
  }
  throw new SlowObjectCopyRefused(target, objects);
}

/** Remove the staged key and any unpublished atomic writes owned by this restore. */
export function removeRestoreStorageKey(root: string): boolean {
  const directory = restoreKeyDirectory(root);
  const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (entry === undefined) return false;
  if (!entry.isDirectory()) throw new Error('The restore storage key directory must be a directory.');
  const files = fs.readdirSync(directory);
  const staged = files.filter(file => file === STAGED_KEY_FILE || /^key\.json\.tmp-\d+-[a-f0-9]{24}$/.test(file));
  for (const file of staged) fs.unlinkSync(path.join(directory, file));
  if (staged.length === files.length) {
    fs.rmdirSync(directory);
    syncDirectoryForDurability(root);
  } else if (staged.length > 0) syncDirectoryForDurability(directory);
  return staged.length > 0;
}
