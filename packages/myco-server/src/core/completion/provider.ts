import { withDeadline } from '../deadline.js';
import { maskCapturedSecrets } from '@goondocks/myco-shared/secret-shapes';
import type { CaptureMask } from '../adapters.js';
import { QUICK_JOBS_DEFAULT_MODEL, type CompletionOutputLimit, type QuickJobsHold, type QuickJobsModelOption } from '@goondocks/myco-shared/settings-contract';

/** One bounded, non-streaming OpenAI-shaped completion. */
export const COMPLETION_MODEL_CHARS = 256;
export const COMPLETION_BASE_URL_CHARS = 2048;
export const DIRECT_TITLE_BUDGET_MS = 25_000;
export const DIRECT_TITLE_SETTLEMENT_MS = 5_000;
export const COMPLETION_TIMEOUT_MS = 30_000;
export const COMPLETION_OUTPUT_TOKENS = 3_000;
export const DIRECT_CALL_WINDOW_MS = 60_000;
export const DIRECT_CALLS_PER_MINUTE = 10;
export const COMPLETION_ATTEMPTS = 2;
export const DEFAULT_COMPLETION_MODEL = QUICK_JOBS_DEFAULT_MODEL;

export interface CompletionRequest {
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
  schema?: Record<string, unknown>;
  timeoutMs?: number;
}
export interface CompletionAnswer {
  text: string;
  usage: { input: number; output: number } | null;
}
/** USD per million tokens, as the answerer that serves the model publishes it. */
export interface CompletionPrice { input: number; output: number }
export interface CompletionProvider {
  model: string;
  /** What this answerer charges for `model`, where Myco knows it; absent, a call's cost is unknown. */
  price?: CompletionPrice;
  complete(request: CompletionRequest): Promise<CompletionAnswer>;
}
/** A chosen provider that answers nothing now: no call leaves, and no other answerer takes its work. */
export interface QuickJobsHeld { held: QuickJobsHold }
/** Who answers quick jobs now: a model, a held choice, or `null` where a runner's agent answers. */
export type QuickJobsCompletion = CompletionProvider | QuickJobsHeld | null;
export const isHeld = (answer: QuickJobsCompletion): answer is QuickJobsHeld => answer !== null && 'held' in answer;
/** A catalogue model's published price. */
export const catalogPrice = (option: QuickJobsModelOption | undefined): CompletionPrice | undefined =>
  option === undefined ? undefined : { input: option.usdPerMillionInput, output: option.usdPerMillionOutput };
export type CompletionFailure = 'rate_limited' | 'timeout' | 'unreachable' | 'redirect' | 'http' | 'invalid_response' | 'invalid_answer';
/** Failures that say nothing about what was asked: a passed deadline, no answer, an HTTP error, or a body that is not a completion. */
export const PROVIDER_FAULTS: readonly CompletionFailure[] = ['timeout', 'unreachable', 'redirect', 'http', 'invalid_response'];
export class CompletionUnavailable extends Error {
  constructor(readonly code: CompletionFailure, readonly status?: number) {
    super(`completion_${code}${status === undefined ? '' : ` (HTTP ${status})`}`);
  }
}

/**
 * The schema format served by OpenAI-compatible endpoints. The output limit goes under `outputLimit`: `max_tokens`
 * unless a bundled provider's catalogue entry names `max_completion_tokens`.
 */
export const completionInput = (request: CompletionRequest, outputLimit: CompletionOutputLimit = 'max_tokens', mask: CaptureMask = maskCapturedSecrets) => ({
  messages: request.messages.map(message => ({ ...message, content: mask(message.content) })), stream: false,
  ...(outputLimit === 'max_tokens' ? { max_tokens: COMPLETION_OUTPUT_TOKENS } : { max_completion_tokens: COMPLETION_OUTPUT_TOKENS }),
  ...(request.schema === undefined ? {} : { response_format: { type: 'json_schema', json_schema: { name: 'response', strict: true, schema: JSON.parse(mask(JSON.stringify(request.schema))) as Record<string, unknown> } } }),
});

/** Provider words and reasoning never become the answer or an error message. */
export function completionAnswer(body: unknown): CompletionAnswer {
  const held = body as { choices?: { message?: { content?: unknown } }[]; response?: unknown; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } } | null;
  const content = held?.choices?.[0]?.message?.content ?? held?.response;
  const text = content !== null && typeof content === 'object' && !Array.isArray(content) ? JSON.stringify(content) : content;
  if (typeof text !== 'string') throw new CompletionUnavailable('invalid_response');
  const input = held?.usage?.prompt_tokens;
  const output = held?.usage?.completion_tokens;
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  return { text, usage: valid(input) && valid(output) ? { input, output } : null };
}

/** An abort deadline covers the provider request and reading its answer. */
export function boundedCompletion(work: (signal: AbortSignal) => Promise<unknown>, timeoutMs = COMPLETION_TIMEOUT_MS): Promise<CompletionAnswer> {
  return withDeadline(Math.max(1, Math.min(timeoutMs, COMPLETION_TIMEOUT_MS)), async (signal) => {
    try {
      const body = await work(signal);
      signal.throwIfAborted();
      return completionAnswer(body);
    } catch (error) {
      if (signal.aborted) throw new CompletionUnavailable('timeout');
      if (error instanceof CompletionUnavailable) throw error;
      throw new CompletionUnavailable('unreachable');
    }
  });
}

/** A call's cost from the price its answerer publishes; unknown without one, or without usage. */
export function completionCost(price: CompletionPrice | undefined, usage: CompletionAnswer['usage']): number | null {
  return price === undefined || usage === null ? null : (usage.input * price.input + usage.output * price.output) / 1_000_000;
}

/** Direct-call evidence uses the shared identity shape without a runner attempt. */
export function completionAccounting(model: string, price: CompletionPrice | undefined, usage: CompletionAnswer['usage'], unknownAttempts = 0) {
  return JSON.stringify({
    identity: { status: 'reported', source: 'deployment_direct_call', primary: { model, provider: 'direct' },
      models: [{ model, provider: 'direct', source: 'deployment_direct_call', usage: null }] },
    usage, usageComplete: unknownAttempts === 0, unknownAttempts, costProvenance: completionCost(price, usage) === null ? 'unavailable' : 'model_pricing',
  });
}
