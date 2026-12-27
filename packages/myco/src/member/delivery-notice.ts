/**
 * What the member tells the person when its capture can no longer reach the
 * Deployment on its own: the credential's rotation was refused for good, so
 * delivery stops at the token's expiry — or already has — or a credential that
 * does not rotate has expired.
 *
 * Capture keeps spooling either way; the notice says so and names the one act
 * that resumes delivery. Every hook that dials prints it to stderr, and the
 * session-start and prompt hooks of a symbiont that takes an injection hand it
 * to the agent, which is where a person working in the session reads it.
 */
import type { MemberSpool } from './spool.js';
import type { HookResponse } from '../hooks/response.js';
import type { CredentialRecord } from './credential.js';
import { readSessionState, updateSessionState } from './session-state.js';
import { rejoinHint } from '@goondocks/myco-shared/member-protocol';

/** The act that replaces a credential the Deployment no longer rotates; one text, shared with the dashboard's own labels. */
export { rejoinHint } from '@goondocks/myco-shared/member-protocol';

/** Signing in comes first: it is all an ended sign-in needs, and one that fails leaves what is stored as it was. A server older than this machine refuses it too. */
export const refusedTokenAdvice = (serverUrl?: string): string =>
  `To fix it, ${rejoinHint(serverUrl)}. If that is refused too, ask an administrator whether you are still a member; if you are, update the Deployment, then run \`myco update\` on this machine.`;

/** The notice for a credential, or null while it is still rotating, or does not rotate and has not expired. */
export function deliveryNotice(credential: Pick<CredentialRecord, 'serverUrl' | 'expiresAt' | 'refreshTerminal' | 'refreshTerminalReason' | 'nonRotating' | 'refusedAt'>, now: number): string | null {
  if (credential.nonRotating === true && credential.refreshTerminal !== true) {
    const endedAt = credential.refusedAt ?? (credential.expiresAt !== undefined && credential.expiresAt <= now ? credential.expiresAt : undefined);
    if (endedAt === undefined) return null;
    return `Myco capture is not being delivered: this machine's credential for ${credential.serverUrl} does not rotate, and the server stopped accepting it at ${new Date(endedAt).toISOString()} (it expired, or was stopped). What is captured stays on this machine and is delivered once you ${rejoinHint(credential.serverUrl)}.`;
  }
  if (credential.refreshTerminal !== true) return null;
  if (credential.refreshTerminalReason === 'unauthorized') {
    return `Myco capture is not being delivered to ${credential.serverUrl}. What is captured stays on this machine. ${refusedTokenAdvice(credential.serverUrl)}`;
  }
  if (credential.refreshTerminalReason === 'replayed') {
    return `Myco capture is not being delivered: this machine's credential for ${credential.serverUrl} was used from two places and has been revoked for safety. What is captured stays on this machine and is delivered once you ${rejoinHint(credential.serverUrl)}.`;
  }
  if (credential.expiresAt !== undefined && credential.expiresAt > now) {
    return `Myco can no longer renew this machine's membership of ${credential.serverUrl} (the machine was inactive too long, or its credential ended); capture stops reaching it at ${new Date(credential.expiresAt).toISOString()}. To keep it delivered, ${rejoinHint(credential.serverUrl)}.`;
  }
  return `Myco capture is not being delivered: this machine's membership of ${credential.serverUrl} has ended (the machine was inactive too long, or its credential ended). What is captured stays on this machine and is delivered once you ${rejoinHint(credential.serverUrl)}.`;
}

/** How long a session whose agent was handed the notice goes before a prompt hands it over again. */
export const DELIVERY_NOTICE_REPEAT_MS = 24 * 60 * 60 * 1000;

/**
 * How a hook of one session hands its agent the notice. A session's start always does. A prompt does when the session
 * has not been handed one within `DELIVERY_NOTICE_REPEAT_MS`: a session that was already open when the credential
 * ended is told at its next prompt, and one that stays open is told again a day later. Each handing is recorded in
 * the session's state.
 */
export function sessionNotice(spool: MemberSpool, sessionId: string, now: () => number, on: 'start' | 'prompt'): (text: string, response: HookResponse) => HookResponse {
  return (text, response) => {
    const handedAt = on === 'start' ? undefined : readSessionState(spool.dir, sessionId).deliveryNoticeAt;
    if (handedAt !== undefined && now() - handedAt < DELIVERY_NOTICE_REPEAT_MS) return response;
    updateSessionState(spool, sessionId, (state) => { state.deliveryNoticeAt = now(); }, now());
    return withNotice(text, response);
  };
}

/** A hook answer with the notice after whatever it already carries, in each of the forms the answer may take. */
export function withNotice(text: string, response: HookResponse): HookResponse {
  return {
    ...response,
    additionalContext: [response.additionalContext, text].filter((part): part is string => part !== undefined && part.length > 0).join('\n\n'),
    ...(response.additionalSteps ? { additionalSteps: [...response.additionalSteps, text] } : {}),
  };
}
