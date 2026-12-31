import { isUtf8 } from 'node:buffer';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolveMycoHome } from '../paths/home.js';
import { captureMask } from './capture-credentials.js';

export type CaptureFormat = 'field' | 'transcript';
type Mask = ReturnType<typeof captureMask>;
const hookMask = new AsyncLocalStorage<{ home: string; mask: Mask; env: NodeJS.ProcessEnv }>();

/** One snapshot of the hook's pinned home and environment across staged bytes, journal and receipts. */
export function withCaptureMask<T>(home: string, mask: Mask, env: NodeJS.ProcessEnv, work: () => T): T {
  return hookMask.run({ home, env, mask }, work);
}

export function memberMask(home?: string, token?: string): Mask {
  const held = hookMask.getStore();
  if (held && token === undefined && (home === undefined || held.home === home)) return held.mask;
  return captureMask(home ?? held?.home ?? resolveMycoHome(), token, held?.env);
}

export function maskedValue<T>(value: T, mask: Mask): T {
  const raw = JSON.stringify(value);
  if (raw === undefined) return value;
  const masked = mask(raw);
  return masked === raw ? value : JSON.parse(masked) as T;
}

export function boundedCapture(mycoHome: string | undefined, text: string, limit: number): string {
  return text.length <= limit ? text : memberMask(mycoHome)(text).slice(0, limit);
}

/** A transcript is JSON per line. A staged prompt or plan is one text, including multiline keys. */
export function maskedBytes(bytes: Uint8Array, mediaType: string, mask: Mask, format: CaptureFormat = 'field'): Uint8Array {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), text = isUtf8(buffer);
  // A drawing is text under an image's label, in whatever encoding.
  if (!text && /^image\/(?!svg)/.test(mediaType)) return bytes;
  // An overlong record or a resumed upload may start or end inside a UTF-8 sequence.
  const encoding = text ? 'utf8' : 'latin1';
  const input = buffer.toString(encoding);
  const output = format === 'transcript' ? input.replace(/[^\n]+/g, line => mask(line, true)) : mask(input);
  return output === input ? bytes : Buffer.from(output, encoding);
}
