/**
 * Decision models: a caller gives a named question and the text it is about, and gets back a probability for each item
 * and which model answered, or why none did. Nothing here writes text or acts on a probability.
 *
 * One question goes to one provider, the first in order that can answer. A failure holds that provider and the question
 * goes unanswered; the questions after it go to the next in line until the held provider, asked again once its retry
 * time comes, answers. A question outside its bounds is refused before any provider is chosen.
 */
import { withDeadline } from '../deadline.js';
import type { DecisionState } from '@goondocks/myco-shared/decision-contract';
import { DECISION_PROVIDER_WORDS, decisionHoldWords } from '@goondocks/myco-shared/decision-words';
import { credentialKind } from '@goondocks/myco-shared/harness-providers';
import { type DecisionHold, type DecisionProvider, type DecisionRefusal, type DecisionStanding, type DecisionUnanswered, type DecisionUse } from '@goondocks/myco-shared/vocabulary';
import { addDecisionRecord, type DecisionRecord } from '../../db/decision/records.js';
import { addDecisionSpend, decisionSpendSince, requestsNeverAnswered, type DecisionSpend } from '../../db/decision/hours.js';
import { claimDecisionRetry, clearDecisionHold, decisionHolds, recordDecisionFailure, type DecisionHoldRow } from '../../db/decision/holds.js';
import { commit } from '../../db/index.js';
import { HOUR_MS, RUN_HOUR_RETENTION_MS } from '../../db/runs/run-hours.js';
import type { ProjectKey } from '../../read/scope.js';
import { classify, emit } from '../../telemetry.js';
import type { ServerEnv } from '../adapters.js';
import { retryAfterMs } from '../embedding/provider.js';
import { backoff } from '../embedding/provider-failure.js';
import { providerKeyVerdict } from '../provider-credentials.js';
import { providerHttp } from '../provider-http.js';
import { deploymentSecretStore, type SealedSnapshot } from '../secrets.js';
import { DECISION_KEY, decisionHoldFor, DecisionUnavailable, type DecisionFailure } from './provider.js';
import { decisionIsOn, decisionOrder } from './switches.js';
import { DECISION_MODELS, DECISION_QUESTIONS, DECISION_THRESHOLDS, decisionInputTokens, decisionMeasured, decisionProbabilities, decisionRefusalOf, PreparedDecision, type DecisionAsk } from './questions.js';

export type DecisionEnv = Pick<ServerEnv, 'db' | 'wrappingKey' | 'outbound' | 'includedDecisionModel'>;

/** A provider that refused a text this many times in an hour, and answered nothing in it, is taken to refuse every text. */
const REFUSES_ALL_AFTER = 5;

/** How long one question holds the turn to ask a held provider again. */
const RETRY_CLAIM_MS = 60_000;

export type DecisionAnswer =
  | { kind: 'answered'; provider: DecisionProvider; model: string; /** The text every item was judged against, as it was sent: masked and shortened. */ subject: string; /** One per item in the order asked; a provider can judge only the first of them. */ probabilities: number[] }
  | { kind: 'refused'; reason: DecisionRefusal }
  | { kind: 'unanswered'; reason: DecisionUnanswered; provider: DecisionProvider | null };

interface Candidate {
  id: DecisionProvider;
  standing: DecisionStanding;
  hold: { reason: DecisionHold; since: number | null; retryAt: number | null } | null;
  credential: string | null;
  generation: string;
  failures: number;
}

/** Every provider in the order it is tried, with the one reading of the sealed keys they stand on. */
async function candidates(env: DecisionEnv): Promise<{ sealed: SealedSnapshot; providers: Candidate[] }> {
  const [sealed, rows, order] = await Promise.all([deploymentSecretStore(env.db, env.wrappingKey).snapshot(DECISION_KEY.slot), decisionHolds(env.db), decisionOrder(env)]);
  const held = (id: DecisionProvider, reason: DecisionHold): Candidate =>
    ({ id, standing: 'held', hold: { reason, since: null, retryAt: null }, credential: null, generation: '', failures: 0 });
  const usable = (id: DecisionProvider, credential: string | null, generation: string): Candidate => {
    const row = rows.find((hold) => hold.provider === id && hold.key_generation === generation);
    return { id, credential, generation, failures: row?.failures ?? 0, standing: row === undefined ? 'next' : 'held', hold: row === undefined ? null : holdOf(row) };
  };
  const unset = (id: DecisionProvider): Candidate => {
    const removed = rows.find((row) => row.provider === id && row.reason === 'removed');
    return { id, credential: null, generation: '', failures: 0, ...(removed === undefined ? { standing: 'no_key', hold: null } : { standing: 'held', hold: holdOf(removed) }) };
  };
  const keyed = (id: DecisionProvider): Candidate => {
    if (sealed.kind === 'unreadable') return sealed.stored ? held(id, 'unreadable') : unset(id);
    if (sealed.key === null) return unset(id);
    return providerKeyVerdict(DECISION_KEY.slot, credentialKind(sealed.key.value)) === 'ready' ? usable(id, sealed.key.value, sealed.key.generation) : held(id, 'not_api_key');
  };
  const included = (id: DecisionProvider): Candidate => env.includedDecisionModel === undefined
    ? { id, standing: 'not_offered', hold: null, credential: null, generation: '', failures: 0 }
    : sealed.kind === 'unreadable' ? held(id, 'unreadable') : usable(id, null, '');
  const providers = order.map((id) => id === DECISION_KEY.provider ? keyed(id) : included(id));
  const first = providers.find((provider) => provider.standing === 'next');
  if (first !== undefined) first.standing = 'answering';
  return { sealed, providers };
}

const holdOf = (row: DecisionHoldRow): NonNullable<Candidate['hold']> => ({ reason: row.reason, since: row.since, retryAt: row.retry_at });

/** Whether the next question asks this held provider again. */
const retryDue = ({ standing, hold }: Candidate, now: number): boolean => standing === 'held' && hold !== null && hold.retryAt !== null && hold.retryAt <= now;

/** The providers a question may go to, in order: each held one whose retry time has come, then the one that answers. */
const inTurn = (providers: readonly Candidate[], now: number): Candidate[] => {
  const at = providers.findIndex((provider) => provider.standing === 'answering');
  return (at === -1 ? providers : providers.slice(0, at + 1)).filter((provider) => provider.standing === 'answering' || retryDue(provider, now));
};

/** The one provider this question goes to, with the retry time it claimed where that provider is held and no other question is asking it. */
async function choose(env: DecisionEnv, providers: readonly Candidate[], now: number): Promise<{ provider: Candidate; claimedUntil: number | null } | null> {
  for (const provider of inTurn(providers, now)) {
    if (provider.standing === 'answering') return { provider, claimedUntil: null };
    const claimedUntil = now + RETRY_CLAIM_MS;
    const [claimed] = await commit(env.db, claimDecisionRetry.bind(provider.id, provider.generation, now, claimedUntil));
    if (claimed.results.length === 1) return { provider, claimedUntil };
  }
  return null;
}

async function send(env: DecisionEnv, provider: Candidate, request: PreparedDecision, signal: AbortSignal): Promise<unknown> {
  if (provider.id !== DECISION_KEY.provider) return env.includedDecisionModel!(request, signal);
  const post = providerHttp(env.outbound, (response, kind) => new DecisionUnavailable(kind === 'redirect' ? { kind, status: response.status }
    : { kind, status: response.status, retryAfterMs: retryAfterMs(response.headers.get('retry-after'), Date.now()), detail: null }));
  const response = await post({ url: DECISION_KEY.address, credential: provider.credential, signal, body: { model: DECISION_MODELS[provider.id].model, ...request.body } });
  try { return await response.json(); }
  catch (error) { if (signal.aborted) throw error; throw new DecisionUnavailable({ kind: 'invalid' }); }
}

const failureOf = (error: unknown, signal: AbortSignal): DecisionFailure =>
  error instanceof DecisionUnavailable ? error.failure : signal.aborted ? { kind: 'timeout' } : { kind: 'unreachable', detail: null };

const pages = <T>(items: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_page, index) => items.slice(index * size, (index + 1) * size));

/** Who one question may be put to, by one reading of its switch, the stored keys and the holds. */
type Askable = { sealed: Exclude<SealedSnapshot, { kind: 'unreadable' }>; providers: Candidate[] };

/** The providers whose answer to this question can be acted on, the first that can answer first; or why it is not asked. */
async function askable(env: DecisionEnv, use: DecisionUse, only?: DecisionProvider): Promise<Askable | DecisionUnanswered> {
  if (only === undefined && !await decisionIsOn(env, use)) return 'switched_off';
  const { sealed, providers } = await candidates(env);
  if (sealed.kind === 'unreadable') return 'store_unreadable';
  const asked = providers.filter(({ id }) => only === undefined ? decisionMeasured(use, id) : id === only);
  const next = asked.some(({ standing }) => standing === 'answering') ? undefined : asked.find(({ standing }) => standing === 'next');
  return { sealed, providers: asked.map((provider) => provider === next ? { ...provider, standing: 'answering' } : provider) };
}

/** Asks one named question about each item. Every text is masked here, whoever calls. `only` asks that provider and no other, whether or not the decision is switched on. */
export async function askDecision<U extends DecisionUse>(env: DecisionEnv, ask: DecisionAsk<U>, now: number, only?: DecisionProvider): Promise<DecisionAnswer> {
  const refusal = decisionRefusalOf(ask);
  if (refusal !== null) return { kind: 'refused', reason: refusal };
  const from = await askable(env, ask.use, only);
  return typeof from === 'string' ? { kind: 'unanswered', reason: from, provider: null } : put(env, from, ask, now);
}

/** Asks this question by the one reading that found a provider for it, or null where none would answer now: a caller whose question costs work to prepare asks this first. */
export async function readyToAsk<U extends DecisionUse>(env: DecisionEnv, use: U, now: number): Promise<((ask: DecisionAsk<U>) => Promise<DecisionAnswer>) | null> {
  const from = await askable(env, use);
  if (typeof from === 'string' || inTurn(from.providers, now).length === 0) return null;
  return async (ask) => {
    const refusal = decisionRefusalOf(ask);
    return refusal !== null ? { kind: 'refused', reason: refusal } : put(env, from, ask, now);
  };
}

async function put(env: DecisionEnv, { sealed, providers }: Askable, ask: DecisionAsk, now: number): Promise<DecisionAnswer> {
  const chosen = await choose(env, providers, now);
  if (chosen === null) return { kind: 'unanswered', reason: 'no_provider', provider: null };

  const { provider, claimedUntil } = chosen;
  const spec = DECISION_MODELS[provider.id];
  const spent: DecisionSpend = { requests: 0, items: 0, inputTokens: 0, costUsd: 0, unmeasured: 0 };
  const one = async (request: PreparedDecision, signal: AbortSignal): Promise<number[] | DecisionFailure> => {
    if (signal.aborted) return { kind: 'timeout' };
    spent.requests += 1;
    spent.items += request.items;
    let reply: unknown = null;
    try {
      reply = await send(env, provider, request, signal);
      return decisionProbabilities(reply, request.items, spec) ?? { kind: 'invalid' };
    } catch (error) { return failureOf(error, signal); }
    finally {
      const tokens = decisionInputTokens(reply);
      if (tokens === null) spent.unmeasured += 1;
      else {
        spent.inputTokens += tokens;
        spent.costUsd += tokens * spec.usdPerMillionInputTokens / 1_000_000;
      }
    }
  };

  const probabilities: number[] = [];
  const failures: DecisionFailure[] = [];
  const requests = PreparedDecision.of(ask, spec, sealed.mask);
  await withDeadline(DECISION_QUESTIONS[ask.use].timeoutMs, async (signal) => {
    for (const wave of pages(requests, spec.shape[ask.use].requestsAtOnce)) {
      for (const result of await Promise.all(wave.map((request) => one(request, signal)))) {
        if (Array.isArray(result)) probabilities.push(...result); else failures.push(result);
      }
      if (failures.length > 0) break;
    }
  });

  const holds = failures.map((failure) => decisionHoldFor(failure, provider.failures, now)).filter((hold) => hold !== null);
  const hour = now - now % HOUR_MS;
  // One text can be refused where the next is fine, so a refusal alone holds nothing.
  if (failures.length > 0 && holds.length === 0 && await requestsNeverAnswered(env.db, hour, provider.id, spec.model) + spent.requests >= REFUSES_ALL_AFTER)
    holds.push({ reason: 'failed', retryAt: now + backoff(provider.failures) });
  const hold = holds.reduce<typeof holds[number] | null>((longest, next) => longest === null || next.retryAt > longest.retryAt ? next : longest, null);
  await commit(env.db,
    ...(spent.requests === 0 ? [] : [addDecisionSpend(hour, ask.use, provider.id, spec.model, spent)]),
    ...(hold !== null ? [recordDecisionFailure.bind(provider.id, hold.reason, provider.generation, provider.failures + 1, now, hold.retryAt, DECISION_KEY.slot)] : []),
    ...(failures.length === 0 && claimedUntil !== null ? [clearDecisionHold.bind(provider.id, provider.generation, claimedUntil)] : []));
  if (failures.length > 0) return { kind: 'unanswered', reason: hold === null ? 'input_refused' : 'provider_failed', provider: provider.id };
  return { kind: 'answered', provider: provider.id, model: spec.model, subject: requests[0]!.subject, probabilities };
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
  return `${who}: ${reasons.length === 0 ? providers[at]!.id === DECISION_KEY.provider ? 'a TypeSafe key is stored' : 'it is first in the list' : reasons.join(', and ')}.`;
}

/** Which provider answers and why, what each one is sent, the measured thresholds, and what was spent in the kept hours. */
export async function readDecisionState(env: DecisionEnv, now: number): Promise<DecisionState> {
  const since = now - now % HOUR_MS - RUN_HOUR_RETENTION_MS;
  const [{ providers }, spent] = await Promise.all([candidates(env), decisionSpendSince(env.db, since)]);
  return {
    answering: providers.find((provider) => provider.standing === 'answering')?.id ?? null,
    askedAgain: inTurn(providers, now).find((provider) => provider.standing === 'held')?.id ?? null,
    why: why(providers),
    providers: providers.map(({ id, standing, hold }) => ({ id, ...DECISION_PROVIDER_WORDS[id], model: DECISION_MODELS[id].model, standing, hold })),
    thresholds: DECISION_THRESHOLDS,
    spend: { since, rows: [...spent] },
  };
}

/** Every held provider and the one answering instead; Health reads it. Unreadable stored keys are their own item there. */
export async function heldDecisionProviders(env: DecisionEnv): Promise<Array<NonNullable<Candidate['hold']> & { provider: DecisionProvider; answering: DecisionProvider | null }>> {
  const { providers } = await candidates(env);
  const answering = providers.find((provider) => provider.standing === 'answering')?.id ?? null;
  return providers.flatMap(({ id, hold }) => hold === null || hold.reason === 'unreadable' ? [] : [{ provider: id, ...hold, answering }]);
}

/** Keeps what was decided, for Settings to show. What it was decided for stands without it, so a failure to keep it is reported and goes no further. */
export async function recordDecision(env: Pick<DecisionEnv, 'db'>, scope: ProjectKey, record: DecisionRecord, now: number): Promise<void> {
  await commit(env.db, addDecisionRecord(scope, record, now))
    .catch((error) => unrecorded(scope, record, error));
}

const unrecorded = ({ projectId }: ProjectKey, { use }: DecisionRecord, error: unknown) => emit({ kind: 'decision_record_failed', projectId, use, error_class: classify(error) });

/** The same once the answer has gone out, for a decision a person or an agent waits on. */
export function recordDecisionLater(env: Pick<ServerEnv, 'db' | 'afterResponse'>, scope: ProjectKey, record: DecisionRecord, now: number): void {
  try { env.afterResponse(() => recordDecision(env, scope, record, now)); }
  catch (error) { unrecorded(scope, record, error); }
}
