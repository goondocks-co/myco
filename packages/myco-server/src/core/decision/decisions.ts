/**
 * Decision models: a caller gives a named question and the text it is about, and gets back a probability for each item
 * and which model answered, or why none did. Nothing here writes text or acts on a probability.
 *
 * One question goes to one provider, the first in order that can answer. A failure holds that provider and the question
 * goes unanswered; the questions after it go to the next in line until the held provider, asked again once its retry
 * time comes, answers.
 */
import type { DecisionState } from '@goondocks/myco-shared/decision-contract';
import { DECISION_PROVIDER_WORDS, decisionHoldWords } from '@goondocks/myco-shared/decision-words';
import { credentialKind } from '@goondocks/myco-shared/harness-providers';
import { decisionProvider, type DecisionHold, type DecisionProvider, type DecisionStanding, type DecisionUnanswered, type DecisionUse } from '@goondocks/myco-shared/vocabulary';
import { addDecisionSpend, decisionSpendSince, type DecisionSpend } from '../../db/decision/hours.js';
import { claimDecisionRetry, clearDecisionHold, decisionHolds, recordDecisionFailure, type DecisionHoldRow } from '../../db/decision/holds.js';
import { commit } from '../../db/index.js';
import { HOUR_MS, RUN_HOUR_RETENTION_MS } from '../../db/runs/run-hours.js';
import type { CaptureMask, ServerEnv } from '../adapters.js';
import { providerCaptureMask } from '../capture-mask.js';
import { retryAfterMs } from '../embedding/provider.js';
import { providerKeyVerdict } from '../provider-credentials.js';
import { providerHttp } from '../provider-http.js';
import { deploymentSecretStore, SecretOpenError, SecretValueError } from '../secrets.js';
import { DECISION_KEY, decisionHoldFor, DecisionUnavailable, type DecisionFailure } from './provider.js';
import { DECISION_MODELS, DECISION_THRESHOLDS, decisionReply, decisionRequest, type DecisionAsk, type DecisionItem, type DecisionRequest } from './questions.js';

type DecisionEnv = Pick<ServerEnv, 'db' | 'wrappingKey' | 'outbound' | 'includedDecisionModel'>;

/** How long one question may take, across all its requests. */
const DECISION_TIMEOUT_MS = 10_000;
/** How long one question holds the turn to ask a held provider again. */
const RETRY_CLAIM_MS = 60_000;

export type DecisionAnswer =
  | { kind: 'answered'; provider: DecisionProvider; model: string; /** One per item, in the order asked. */ probabilities: number[] }
  | { kind: 'unanswered'; reason: DecisionUnanswered; provider: DecisionProvider | null };

interface Candidate {
  id: DecisionProvider;
  standing: DecisionStanding;
  hold: { reason: DecisionHold; since: number | null; retryAt: number | null } | null;
  credential: string | null;
  generation: string;
  failures: number;
}

type StoredKey = { kind: 'none' } | { kind: 'unreadable' } | { kind: 'key'; value: string; generation: string };

async function storedKey(env: DecisionEnv): Promise<StoredKey> {
  try {
    const sealed = await deploymentSecretStore(env.db, env.wrappingKey).getSealed(DECISION_KEY.slot);
    return sealed === null ? { kind: 'none' } : { kind: 'key', ...sealed };
  } catch (error) {
    if (error instanceof SecretOpenError || error instanceof SecretValueError) return { kind: 'unreadable' };
    throw error;
  }
}

/** Every provider in the order it is tried, and the mask its text passes through; the mask is null where the stored keys cannot be read. */
async function candidates(env: DecisionEnv): Promise<{ mask: CaptureMask | null; providers: Candidate[] }> {
  const [mask, key, rows] = await Promise.all([providerCaptureMask(env), storedKey(env), decisionHolds(env.db)]);
  const held = (id: DecisionProvider, reason: DecisionHold): Candidate =>
    ({ id, standing: 'held', hold: { reason, since: null, retryAt: null }, credential: null, generation: '', failures: 0 });
  const usable = (id: DecisionProvider, credential: string | null, generation: string): Candidate => {
    if (mask === null) return held(id, 'unreadable');
    const row = rows.find((hold) => hold.provider === id && hold.key_generation === generation);
    return { id, credential, generation, failures: row?.failures ?? 0, standing: row === undefined ? 'next' : 'held', hold: row === undefined ? null : holdOf(row) };
  };
  const keyed = (id: DecisionProvider): Candidate => {
    switch (key.kind) {
      case 'unreadable': return held(id, 'unreadable');
      case 'none': {
        const removed = rows.find((row) => row.provider === id && row.reason === 'removed');
        return { id, credential: null, generation: '', failures: 0, ...(removed === undefined ? { standing: 'no_key', hold: null } : { standing: 'held', hold: holdOf(removed) }) };
      }
      case 'key': return providerKeyVerdict(DECISION_KEY.slot, credentialKind(key.value)) === 'ready' ? usable(id, key.value, key.generation) : held(id, 'not_api_key');
    }
  };
  const included = (id: DecisionProvider): Candidate => env.includedDecisionModel === undefined
    ? { id, standing: 'not_offered', hold: null, credential: null, generation: '', failures: 0 } : usable(id, null, '');
  const providers = decisionProvider.values.map((id) => id === DECISION_KEY.provider ? keyed(id) : included(id));
  const first = providers.find((provider) => provider.standing === 'next');
  if (first !== undefined) first.standing = 'answering';
  return { mask, providers };
}

const holdOf = (row: DecisionHoldRow): NonNullable<Candidate['hold']> => ({ reason: row.reason, since: row.since, retryAt: row.retry_at });

/** The one provider this question goes to: a held one whose retry time has come and that no other question is asking, or the one answering. */
async function choose(env: DecisionEnv, providers: readonly Candidate[], now: number): Promise<Candidate | null> {
  for (const provider of providers) {
    if (provider.standing === 'answering') return provider;
    const retryAt = provider.hold?.retryAt ?? null;
    if (provider.standing !== 'held' || retryAt === null || retryAt > now) continue;
    const [claimed] = await commit(env.db, claimDecisionRetry.bind(provider.id, provider.generation, now, now + RETRY_CLAIM_MS));
    if (claimed.results.length === 1) return provider;
  }
  return null;
}

async function send(env: DecisionEnv, provider: Candidate, request: DecisionRequest, signal: AbortSignal): Promise<unknown> {
  if (provider.id !== DECISION_KEY.provider) return env.includedDecisionModel!(request, signal);
  const post = providerHttp(env.outbound, (response, kind) => new DecisionUnavailable(kind === 'redirect' ? { kind, status: response.status }
    : { kind, status: response.status, retryAfterMs: retryAfterMs(response.headers.get('retry-after'), Date.now()), detail: null }));
  const response = await post({ url: DECISION_KEY.address, credential: provider.credential, signal, body: { model: DECISION_MODELS[provider.id].model, ...request } });
  try { return await response.json(); }
  catch (error) { if (signal.aborted) throw error; throw new DecisionUnavailable({ kind: 'invalid' }); }
}

const failureOf = (error: unknown, signal: AbortSignal): DecisionFailure =>
  error instanceof DecisionUnavailable ? error.failure : signal.aborted ? { kind: 'timeout' } : { kind: 'unreachable', detail: null };

const pages = <T>(items: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_page, index) => items.slice(index * size, (index + 1) * size));

/** Asks one named question about each item. Every text is masked here, whoever calls. */
export async function askDecision<U extends DecisionUse>(env: DecisionEnv, ask: DecisionAsk<U>, now: number): Promise<DecisionAnswer> {
  const { mask, providers } = await candidates(env);
  if (mask === null) return { kind: 'unanswered', reason: 'store_unreadable', provider: null };
  const provider = await choose(env, providers, now);
  if (provider === null) return { kind: 'unanswered', reason: 'no_provider', provider: null };

  const spec = DECISION_MODELS[provider.id];
  const signal = AbortSignal.timeout(DECISION_TIMEOUT_MS);
  const spent: DecisionSpend = { requests: 0, items: 0, inputTokens: 0, costUsd: 0, unmeasured: 0 };
  const one = async (items: readonly DecisionItem<DecisionUse>[]): Promise<number[] | DecisionFailure> => {
    try {
      const reply = decisionReply(await send(env, provider, decisionRequest(ask, items, spec, mask), signal), items.length, provider.id === DECISION_KEY.provider ? spec.model : null);
      if (reply === null) return { kind: 'invalid' };
      spent.requests += 1;
      spent.items += items.length;
      if (reply.inputTokens === null) spent.unmeasured += 1;
      else {
        spent.inputTokens += reply.inputTokens;
        spent.costUsd += reply.inputTokens * spec.usdPerMillionInputTokens / 1_000_000;
      }
      return reply.probabilities;
    } catch (error) { return failureOf(error, signal); }
  };

  const probabilities: number[] = [];
  const failures: DecisionFailure[] = [];
  for (const wave of pages(pages(ask.items, spec.itemsPerRequest), spec.requestsAtOnce)) {
    for (const result of await Promise.all(wave.map(one))) {
      if (Array.isArray(result)) probabilities.push(...result); else failures.push(result);
    }
    if (failures.length > 0) break;
  }

  const holds = failures.map((failure) => decisionHoldFor(failure, provider.failures, now)).filter((hold) => hold !== null);
  const hold = holds[0];
  const writes = [
    ...(spent.requests === 0 ? [] : [addDecisionSpend(now - now % HOUR_MS, ask.use, provider.id, spec.model, spent)]),
    ...(hold !== undefined ? [recordDecisionFailure.bind(provider.id, hold.reason, provider.generation, provider.failures + 1, now, hold.retryAt, DECISION_KEY.slot)]
      : provider.standing === 'held' ? [clearDecisionHold.bind(provider.id, provider.generation)] : []),
  ];
  if (writes.length > 0) await commit(env.db, ...writes);
  if (failures.length > 0) return { kind: 'unanswered', reason: hold === undefined ? 'input_refused' : 'provider_failed', provider: provider.id };
  return { kind: 'answered', provider: provider.id, model: spec.model, probabilities };
}

/** Why a provider is passed over, in words that follow "answers:". */
function passedOver({ id, standing, hold }: Candidate): string {
  if (hold !== null) return `${DECISION_PROVIDER_WORDS[id].label} is held because ${decisionHoldWords(hold.reason)}`;
  return standing === 'no_key' ? 'no TypeSafe key is stored' : 'this server includes no model of its own';
}

function why(providers: readonly Candidate[]): string {
  const at = providers.findIndex((provider) => provider.standing === 'answering');
  const reasons = (at === -1 ? providers : providers.slice(0, at)).map(passedOver);
  const who = at === -1 ? 'No decision model answers' : `${DECISION_PROVIDER_WORDS[providers[at]!.id].label} answers`;
  return `${who}: ${reasons.length === 0 ? 'a TypeSafe key is stored' : reasons.join(', and ')}.`;
}

/** Which provider answers and why, what each one is sent, the measured thresholds, and what was spent in the kept hours. */
export async function readDecisionState(env: DecisionEnv, now: number): Promise<DecisionState> {
  const since = now - now % HOUR_MS - RUN_HOUR_RETENTION_MS;
  const [{ providers }, spent] = await Promise.all([candidates(env), decisionSpendSince(env.db, since)]);
  return {
    answering: providers.find((provider) => provider.standing === 'answering')?.id ?? null,
    why: why(providers),
    providers: providers.map(({ id, standing, hold }) => ({ id, ...DECISION_PROVIDER_WORDS[id], model: DECISION_MODELS[id].model, standing, hold })),
    thresholds: [...DECISION_THRESHOLDS],
    spend: { since, rows: [...spent] },
  };
}

/** Every held provider and the one answering instead; Health reads it. Unreadable stored keys are their own item there. */
export async function heldDecisionProviders(env: DecisionEnv): Promise<Array<NonNullable<Candidate['hold']> & { provider: DecisionProvider; answering: DecisionProvider | null }>> {
  const { providers } = await candidates(env);
  const answering = providers.find((provider) => provider.standing === 'answering')?.id ?? null;
  return providers.flatMap(({ id, hold }) => hold === null || hold.reason === 'unreadable' ? [] : [{ provider: id, ...hold, answering }]);
}
