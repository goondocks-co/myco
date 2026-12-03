import { confirm, password } from '@inquirer/prompts';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import { atomicWriteFileSync } from '@myco/utils/atomic-write.js';
import { cloudflareOperation } from './cloudflare-operation.js';
import { deploymentRecordPath, missingDeploymentRecordMessage, readDeploymentRecord, type CloudflareFetch } from './cloudflare.js';
import { r2ErrorText, r2StorageHeaders, r2StorageUrl, sameR2Target, R2_FETCH_OPTIONS, storageReadKeyRefusal, STORAGE_KEY_COMMAND, type R2Target, type StorageReadKey } from './cloudflare-r2.js';

const KEY_PART_LIMIT = 4096;
const VALIDATION_TIMEOUT_MS = 60_000;
const accessKeyId = z.string().min(1).max(KEY_PART_LIMIT).regex(/^[a-z0-9]+$/i);
const secretAccessKey = z.string().min(1).max(KEY_PART_LIMIT).regex(/^[\x21-\x7e]+$/);
const credentialsSchema = z.object({ accessKeyId, secretAccessKey });
const storedKeySchema = credentialsSchema.extend({ accountId: z.string().min(1), bucketName: z.string().min(1) });

type KeyObservation =
  | { state: 'ready'; key: StorageReadKey }
  | { state: 'missing' | 'unreadable' | 'mismatch' };

const keyPath = (mycoHome?: string): string => path.join(path.dirname(deploymentRecordPath(mycoHome)), 'storage-read-key.json');

function observeKey(target: R2Target, mycoHome?: string): KeyObservation {
  try {
    const parsed = storedKeySchema.safeParse(JSON.parse(fs.readFileSync(keyPath(mycoHome), 'utf8')));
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
  const { state } = observeKey(target, mycoHome);
  if (state === 'ready') return 'Storage read key: held on this machine for this Deployment.';
  if (state === 'missing') return 'Storage read key: absent on this machine.';
  return `Storage read key: ${keyIssue[state]} ${addKey}`;
}

export class StorageKeyCancelled extends Error {
  constructor(guidance = '') {
    super(`Cancelled. No storage read key was saved.${guidance}`);
    this.name = 'StorageKeyCancelled';
  }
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

export const installStorageReadKey = cloudflareOperation(async (options: InstallStorageKeyOptions): Promise<StorageReadKey> => {
  const record = readDeploymentRecord(options.mycoHome);
  if (record === null) throw new Error(missingDeploymentRecordMessage(options.mycoHome));
  if (options.expectedTarget !== undefined && !sameR2Target(record, options.expectedTarget)) {
    throw new Error('The Cloudflare Deployment record changed. No storage read key was saved. Restart the backup to use the current record.');
  }
  const { accountId, bucketName } = record;
  const url = r2StorageUrl({ accountId, bucketName });
  url.search = 'list-type=2&max-keys=1';
  const report = options.report ?? console.log;
  report('In the Cloudflare dashboard, open R2 → Manage API tokens → Create Account API token.');
  report(`Choose Object Read only and apply it only to the ${bucketName} bucket. Copy the Access Key ID and Secret Access Key.`);

  let input: unknown;
  try { input = await (options.readKey ?? (() => readStorageKey(options.input)))(); }
  catch (error) {
    if (error instanceof Error && error.name === 'ExitPromptError') throw new StorageKeyCancelled();
    throw new Error(`The storage read key could not be read. No key was saved. ${addKey}`);
  }
  const parsed = credentialsSchema.safeParse(input);
  if (!parsed.success) throw new Error(`No storage read key was saved. Enter the Access Key ID and Secret Access Key in the hidden prompts or pipe them as two lines. ${addKey}`);

  const key = { accountId, bucketName, ...parsed.data };
  let response: Response;
  try {
    const headers = r2StorageHeaders(key, 'GET', url);
    headers.set('accept-encoding', 'identity');
    response = await (options.fetch ?? fetch)(url.href, {
      ...R2_FETCH_OPTIONS, method: 'GET', signal: AbortSignal.timeout(VALIDATION_TIMEOUT_MS), headers,
    });
  } catch {
    throw new Error(`Cloudflare did not answer the storage read key check. No key was saved. ${addKey}`);
  }
  if (response.status === 401 || response.status === 403) {
    const errorText = response.body === null ? '' : await r2ErrorText(response.body);
    throw new Error(storageReadKeyRefusal(response.status, errorText, bucketName));
  }
  await response.body?.cancel();
  if (response.status !== 200) throw new Error(`Cloudflare could not verify the storage read key (HTTP ${response.status}). No key was saved. ${addKey}`);

  try { atomicWriteFileSync(keyPath(options.mycoHome), JSON.stringify(key) + '\n', { mode: 0o600, durable: true }); }
  catch { throw new Error(`The storage read key could not be saved on this machine. ${addKey}`); }
  report('Storage read key saved on this machine.');
  return key;
});

export interface BackupStorageKeyPrompt {
  isTTY: boolean;
  confirm: () => Promise<boolean>;
  readKey?: () => Promise<unknown>;
}

export async function backupStorageReadKey(
  target: R2Target, options: InstallStorageKeyOptions & { storageKeyPrompt?: BackupStorageKeyPrompt },
): Promise<StorageReadKey | undefined> {
  const held = observeKey(target, options.mycoHome);
  if (held.state === 'ready') return held.key;
  const report = options.report ?? console.log;
  const issue = held.state === 'missing' ? '' : `${keyIssue[held.state]} `;
  const prompt = options.storageKeyPrompt ?? {
    isTTY: process.stdin.isTTY === true,
    confirm: () => confirm({ message: 'Add a storage read key now?', default: false }),
  };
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
