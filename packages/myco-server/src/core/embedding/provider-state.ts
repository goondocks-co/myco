import type { RelationalStore } from '../adapters.js';
import { clearProviderHold, providerConfiguration, providerHold, recordProviderFailure } from '../../db/embeddings/work.js';
import { EmbeddingSwitchFailure, providerFailureAction, PROVIDER_PAUSE_RETRY_MS, VectorReadFailed } from './provider-failure.js';

interface ProviderState { failures: number; retry_at: number | null }

/** A provider hold remains authoritative until its deadline or a configuration change. */
async function embeddingProviderState(db: RelationalStore, model: string): Promise<ProviderState | null> {
  const held = await providerHold(db, model);
  return held === null ? null : { failures: held.failures, retry_at: held.retry_at };
}

export async function embeddingProviderReady(db: RelationalStore, model: string, now: number): Promise<boolean> {
  const held = await embeddingProviderState(db,model);
  return held === null || held.retry_at !== null && held.retry_at <= now;
}

/** The configuration generation fences failures from calls started with a superseded key or endpoint. */
export async function embeddingProviderRevision(db: RelationalStore): Promise<string> {
  return providerConfiguration(db);
}

/** Hold the model off after a failure of `attempt`, taken from the attempt clock, that ran under configuration `revision`. */
export async function recordEmbeddingProviderFailure(db: RelationalStore, model: string, revision: string, error: unknown, now: number, attempt: number): Promise<void> {
  const prior = await embeddingProviderState(db,model);
  const action = providerFailureAction(error instanceof EmbeddingSwitchFailure ? error.failure : error,prior?.failures ?? 0,now);
  if (action.action === 'skip') return;
  await recordProviderFailure(db, model, prior?.failures ?? 0, action.action === 'wait' ? action.until : now + PROVIDER_PAUSE_RETRY_MS, action.reason, revision, attempt);
}

/** What scoring is held under: it asks the vector store alone, so no model's hold covers it. No model key reads like this. */
export const SCORING_HOLD = 'scoring';

/** One read scoring makes of the vector store, or null while an earlier one that failed holds scoring off. */
export async function scoringRead<T>(db: RelationalStore, now: number, read: () => Promise<T>): Promise<T | null> {
  const held = await embeddingProviderState(db, SCORING_HOLD);
  if (held !== null && (held.retry_at === null || held.retry_at > now)) return null;
  const revision = await embeddingProviderRevision(db);
  let answer: T;
  try { answer = await read(); }
  catch (error) {
    await recordEmbeddingProviderFailure(db, SCORING_HOLD, revision, new VectorReadFailed(error), now, 0);
    throw error;
  }
  if (held !== null) await clearEmbeddingProviderHold(db, SCORING_HOLD, 0, revision);
  return answer;
}

/** A success of `attempt` under `revision` clears only a hold whose failing attempts are it or came before it. */
export async function clearEmbeddingProviderHold(db: RelationalStore, model: string, attempt: number, revision: string): Promise<void> {
  await clearProviderHold(db, model, attempt, revision);
}
