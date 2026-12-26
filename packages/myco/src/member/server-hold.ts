/**
 * Why a Deployment takes nothing for now, whatever it was sent: its database is at a limit it names, it answered that
 * it cannot serve the request, or no answer came. A hold says nothing of the bytes that met it, so capture stays on
 * this machine without an end date and is sent once the Deployment takes it.
 */
import { storeLimit, vocabulary } from '@goondocks/myco-shared/member-protocol';
import type { RawAnswer } from './transport.js';

export const serverHold = vocabulary(...storeLimit.values, 'unavailable', 'unreachable');
export type ServerHold = typeof serverHold.values[number];

const HTTP_SERVER_ERROR = 500;
const HTTP_TOO_MANY_REQUESTS = 429;

/** The hold a raw answer shows, or undefined for an answer about the request itself or its credential. */
export function serverHoldOf(raw: RawAnswer): ServerHold | undefined {
  if (raw.kind === 'transport' || raw.kind === 'timeout') return 'unreachable';
  if (raw.kind !== 'response' || (raw.status < HTTP_SERVER_ERROR && raw.status !== HTTP_TOO_MANY_REQUESTS)) return undefined;
  return storeLimit.has(raw.json?.reasonCode) ? raw.json.reasonCode : 'unavailable';
}

/** Each hold as a person reads it, after the Deployment's address. */
const HOLD_WORDS: Readonly<Record<ServerHold, string>> = {
  store_size: 'has no room left in its database',
  store_quota: 'has reached its database’s daily limit',
  unavailable: 'cannot take capture right now',
  unreachable: 'could not be reached',
};

/** Why a Deployment takes nothing for now. */
export const holdWords = (serverUrl: string, hold: ServerHold): string => `${serverUrl} ${HOLD_WORDS[hold]}`;

/** Why capture waits on this machine, until when it is kept, and when it is next sent; `joining`, where its folder has no Project yet, which no drain reaches. */
export function heldCaptureWords(held: { serverUrl: string; hold: ServerHold; nextAt: number; joining?: { kept: string | null } }, now: number): string {
  const next = held.nextAt > now ? `It is sent by itself, with the next try at ${new Date(held.nextAt).toISOString()}.`
    : `The next try is due; ${held.joining !== undefined ? 'the next agent activity there' : 'the next agent activity or `myco member drain`'} starts it.`;
  return `${holdWords(held.serverUrl, held.hold)}. ${held.joining?.kept ?? 'Nothing is lost: capture stays on this machine until the server takes it.'} ${next}`;
}
