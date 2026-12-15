import type { SecretSlotName } from '@goondocks/myco-shared/secret-slots';
import { decisionProvider, type RecordedDecisionHold } from '@goondocks/myco-shared/vocabulary';
import { backoff, PROVIDER_PAUSE_RETRY_MS } from '../embedding/provider-failure.js';
import { INPUT_STATUSES, type EmbeddingFailure } from '../embedding/provider.js';

/** The provider that answers with a stored key, the slot holding it and the address it is sent to. */
export const DECISION_KEY = {
  provider: decisionProvider.key.jev, slot: 'typesafe', address: 'https://api.typesafe.ai/v1/systemone',
} as const satisfies { provider: string; slot: SecretSlotName; address: string };

/** Why one request to a decision model got no usable answer; `invalid` is a reply that does not answer the question. */
export type DecisionFailure = EmbeddingFailure | { kind: 'invalid' };

export class DecisionUnavailable extends Error {
  constructor(readonly failure: DecisionFailure) { super(`decision model unavailable: ${failure.kind}`); }
}

/**
 * What a failure does to its provider: null where it refused only this text, else the hold it enters and when it is
 * asked again. `failures` counts the failures in a row before this one.
 */
export function decisionHoldFor(failure: DecisionFailure, failures: number, now: number): { reason: RecordedDecisionHold; retryAt: number } | null {
  const later = now + backoff(failures);
  switch (failure.kind) {
    case 'input': return null;
    case 'quota': return { reason: 'quota', retryAt: failure.resetsAt };
    case 'timeout': case 'unreachable': return { reason: 'unreachable', retryAt: later };
    case 'redirect': case 'invalid': return { reason: 'failed', retryAt: later };
    case 'http': {
      const { status } = failure;
      if (INPUT_STATUSES.has(status)) return null;
      if (status === 401 || status === 403) return { reason: 'refused', retryAt: now + PROVIDER_PAUSE_RETRY_MS };
      if (status === 429) return { reason: 'rate_limited', retryAt: Math.max(later, now + (failure.retryAfterMs ?? 0)) };
      return { reason: status >= 500 || status === 408 ? 'unreachable' : 'failed', retryAt: later };
    }
  }
}
