import { EmbeddingUnavailable, embeddingDiagnostic, inputRefusal } from './provider.js';
import { EmbeddingDimensionsRefused, VECTOR_DIMENSIONS } from './vectors.js';

const RETRY_BASE_MS = 60_000;
export const PROVIDER_PAUSE_RETRY_MS = 60 * 60_000;
const RETRY_MAX_MS = 60 * 60_000;

/** A failure of the new model, which holds off or pauses the switch rather than failing the run. */
export class EmbeddingSwitchFailure extends Error {
  constructor(readonly failure: unknown) { super(failure instanceof Error ? failure.message : String(failure)); }
}

/** The vector store did not take a write of a vector the model answered with. */
export class VectorWriteFailed extends Error {
  constructor(override readonly cause: unknown) { super(cause instanceof Error ? cause.message : String(cause)); }
}

/** The vector store did not answer a read of the vectors scoring compares. */
export class VectorReadFailed extends Error {
  constructor(override readonly cause: unknown) { super(cause instanceof Error ? cause.message : String(cause)); }
}

/**
 * The provider failure policy: pass this one source over, hold the model off until `until`, or
 * pause for an admin.
 */
type SwitchFailureAction =
  | { action: 'skip'; reason: string }
  | { action: 'wait'; until: number; reason: string }
  | { action: 'pause'; reason: string };

/** The wait after a provider's `failures`-th failure in a row. */
export const backoff = (failures: number): number => Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(failures, 16));

/**
 * What a failure of the embedding model, or of storing its answer, does, in the reader's words. A refusal of one source's text passes that source over;
 * a provider that is busy, slow, unreachable or out of its daily quota is asked again later; one that turns the key
 * down, refuses the request, or answers with results too large for search waits for a configuration change or an admin retry.
 */
export function providerFailureAction(error: unknown, failures: number, now: number): SwitchFailureAction {
  const later = (reason: string, at = now + backoff(failures)): SwitchFailureAction => ({ action: 'wait', until: at, reason });
  const pause = (reason: string): SwitchFailureAction => ({ action: 'pause', reason });
  const refused = inputRefusal(error);
  if (refused !== null) return { action: 'skip', reason: refused };
  if (error instanceof EmbeddingUnavailable) {
    const failure = error.failure;
    const diagnostic = ` (${embeddingDiagnostic(failure)})`;
    switch (failure.kind) {
      case 'input':
        return { action: 'skip', reason: 'the model refused its text' };
      case 'quota':
        return later(`The embedding model's daily allowance is used up${diagnostic}. Myco tries again when it renews.`, failure.resetsAt);
      case 'timeout':
        return later(`The embedding model's provider did not answer in time${diagnostic}. Myco tries again shortly.`);
      case 'unreachable':
        return later(`Myco could not reach the embedding model's provider${diagnostic}. It tries again shortly.`);
      case 'redirect':
        return pause(`The embedding model's provider redirected the request (HTTP ${failure.status})${diagnostic}. Redirects are refused. Check the provider and its endpoint, then resume.`);
      case 'http': {
        const { status } = failure;
        if (status === 401 || status === 403) return pause(`The embedding model's provider turned down its key (HTTP ${status})${diagnostic}. Check the key under Settings → Connections, then resume.`);
        if (status === 429) return later(`The embedding model's provider asked Myco to slow down (HTTP 429)${diagnostic}. Myco tries again when it allows more.`, now + Math.max(backoff(failures), failure.retryAfterMs ?? 0));
        if (status >= 500 || status === 408) return later(`The embedding model's provider had a problem (HTTP ${status})${diagnostic}. Myco tries again shortly.`);
        return pause(`The embedding model's provider refused the request (HTTP ${status})${diagnostic}. Check the model name and the server it runs on, then resume.`);
      }
    }
  }
  if (error instanceof EmbeddingDimensionsRefused) {
    return pause(`The embedding model's results are too large for search, which holds up to ${VECTOR_DIMENSIONS} numbers for each. Cancel the switch and choose a smaller model.`);
  }
  if (error instanceof VectorWriteFailed) return later('The search index did not take what Myco wrote to it. Myco tries again shortly.');
  if (error instanceof VectorReadFailed) return later('The search index did not answer. Myco tries again shortly.');
  return later('The embedding model\'s provider answered with something search cannot use. Myco tries again shortly.');
}
