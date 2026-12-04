import { encodeS3Component, signS3Request, type S3Credentials } from './s3-signing.js';

export const STORAGE_KEY_COMMAND = 'myco server storage-key --target cloudflare';
// Bun’s verbose fetch output can include Authorization.
export const R2_FETCH_OPTIONS = { redirect: 'error', verbose: false } as const;

export interface R2Target {
  accountId: string;
  bucketName: string;
}

export type StorageKey = R2Target & S3Credentials;
export type StorageKeyPurpose = 'backup' | 'restore';
export const RESTORE_STORAGE_PERMISSION = 'Object Read & Write';
export const STAGED_RESTORE_KEY_GUIDANCE = 'Pass --storage-key-from <file> with a working key, or delete the staged key file to be asked again on a terminal.';

export function sameR2Target(left: R2Target, right: R2Target): boolean {
  return left.accountId === right.accountId && left.bucketName === right.bucketName;
}

const ACCOUNT_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const R2_ERROR_BYTES = 8192;

export function r2StorageUrl(target: R2Target, key?: string): URL {
  if (typeof target.accountId !== 'string' || !ACCOUNT_LABEL.test(target.accountId)) throw new Error('Cloudflare account id is invalid');
  const segments = key === undefined ? [target.bucketName] : [target.bucketName, ...key.split('/')];
  if (segments.some(part => part === '.' || part === '..') || !target.bucketName) {
    throw new Error('Cloudflare object path has an invalid segment');
  }
  return new URL(`https://${target.accountId}.r2.cloudflarestorage.com/${segments.map(encodeS3Component).join('/')}`);
}

export function r2StorageHeaders(credentials: S3Credentials, method: 'GET' | 'PUT', url: URL, upload?: { headers: Headers; payloadHash: string }): Headers {
  return signS3Request({ credentials, method, url, region: 'auto', date: new Date(), ...upload });
}

export function r2StorageErrorCode(xml: string): string | undefined {
  const error = /^\s*(?:<\?xml[^?]*\?>\s*)?<Error(?:\s[^>]*)?>([\s\S]*)<\/Error>\s*$/.exec(xml)?.[1]?.trim();
  if (error === undefined) return undefined;
  let offset = 0;
  let code: string | undefined;
  for (const [field, name, value] of error.matchAll(/\s*<([A-Za-z][\w.-]*)>([^<]*)<\/\1>/gy)) {
    offset += field.length;
    if (name === 'Code') {
      if (code !== undefined) return undefined;
      code = value!.trim();
    }
  }
  return offset === error.length ? code : undefined;
}

export function storageKeyRefusal(status: number, xml: string, purpose: StorageKeyPurpose, bucketName?: string, saved = false): string {
  const refusal = `Cloudflare refused the storage ${purpose === 'backup' ? 'read key' : 'key'} (HTTP ${status}).`;
  const install = bucketName === undefined || saved ? refusal : `${refusal} No key was saved.`;
  const skewed = r2StorageErrorCode(xml) === 'RequestTimeTooSkewed';
  if (purpose === 'restore') {
    const check = skewed ? 'Check this machine’s clock and run the command again.'
      : `Check that the key was made in this Deployment’s Cloudflare account, has the ${RESTORE_STORAGE_PERMISSION} permission and applies to the ${bucketName} bucket.`;
    const retry = saved ? STAGED_RESTORE_KEY_GUIDANCE : 'Run the same restore command again with a working key.';
    return `${install} ${check} ${retry}`;
  }
  if (skewed) return `${install} Check this machine’s clock and run the command again.`;
  return bucketName === undefined
    ? `${refusal} Run \`${STORAGE_KEY_COMMAND}\` to replace it.`
    : `${install} Check that the key was made in this Deployment’s Cloudflare account, has the Object Read only permission and applies to the ${bucketName} bucket. Run \`${STORAGE_KEY_COMMAND}\` again.`;
}

export async function r2ErrorText(body: ReadableStream<Uint8Array>): Promise<string> {
  let bytes = 0;
  const bounded = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > R2_ERROR_BYTES) throw new Error('Cloudflare object error response exceeded its byte limit');
      controller.enqueue(chunk);
    },
  }));
  return new Response(bounded).text().catch(() => '');
}
