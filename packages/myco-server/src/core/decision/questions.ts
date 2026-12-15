import type { DecisionProvider, DecisionUse } from '@goondocks/myco-shared/vocabulary';

/** How much of a text is sent: its start, and its end where `tail` is above zero. */
interface Clip { head: number; tail: number }
interface DecisionQuestion {
  /** The question about the item named by `path`. */
  instructions: (path: string) => string;
  criteria: { true: string; false: string };
  /** The text every item is judged against. */
  subject: { name: string; clip: Clip };
  item: { one: string; many: string; fields: Readonly<Record<string, Clip>> };
}

/** Each named question: its wording, its criteria and the text it takes, as its thresholds were measured with. */
export const DECISION_QUESTIONS = {
  prompt_notes: {
    instructions: (path) => `Would knowing \`${path}\` directly help an agent do the specific work that \`prompt\` asks for?`,
    criteria: {
      true: 'The note states a rule, decision, cause, or fix that applies to the exact task, component, or failure the prompt names, so the agent would do the work differently or sooner by knowing it.',
      false: 'The note is about the same project or a neighbouring topic but does not bear on what this prompt asks for, or the prompt does not say what the work is.',
    },
    subject: { name: 'prompt', clip: { head: 4000, tail: 2000 } },
    item: { one: 'note', many: 'notes', fields: { line: { head: 1000, tail: 0 }, body: { head: 3000, tail: 0 } } },
  },
} as const satisfies Record<DecisionUse, DecisionQuestion>;

type Questions = typeof DECISION_QUESTIONS;
export type DecisionItem<U extends DecisionUse> = Readonly<Record<keyof Questions[U]['item']['fields'], string>>;
/** One question: the text it is judged against, and the items it is asked about. */
export interface DecisionAsk<U extends DecisionUse = DecisionUse> {
  use: U;
  subject: string;
  items: readonly [DecisionItem<U>, ...DecisionItem<U>[]];
}

export interface DecisionModel {
  model: string;
  /** How many items one request carries, and how many requests are open at once. */
  itemsPerRequest: number;
  requestsAtOnce: number;
  usdPerMillionInputTokens: number;
}

/** The model each provider is asked, with the request shape it was measured with and its list price. */
export const DECISION_MODELS: Readonly<Record<DecisionProvider, DecisionModel>> = {
  // https://docs.typesafe.ai/models.md
  jev: { model: 'jev-1.14.0', itemsPerRequest: 10, requestsAtOnce: 1, usdPerMillionInputTokens: 0.042 },
  // https://developers.cloudflare.com/workers-ai/models/clef/
  clef: { model: 'clef', itemsPerRequest: 1, requestsAtOnce: 10, usdPerMillionInputTokens: 0.24 },
};

/** The probability at which a question counts as yes, each holding only for the model and request shape it was measured with. */
export const DECISION_THRESHOLDS: ReadonlyArray<{ use: DecisionUse; provider: DecisionProvider; model: string; itemsPerRequest: number; threshold: number; inUse: boolean }> = [
  { use: 'prompt_notes', provider: 'jev', model: 'jev-1.14.0', itemsPerRequest: 10, threshold: 0.7, inUse: false },
];

const clip = (text: string, { head, tail }: Clip): string =>
  text.length <= head + tail ? text : tail === 0 ? text.slice(0, head) : `${text.slice(0, head)}\n[…]\n${text.slice(-tail)}`;

/** One request's body without its model name: the masked, shortened text and one question per item. */
export interface DecisionRequest {
  state: Record<string, unknown>;
  questions: Record<string, { type: 'noul'; instructions: string; criteria: { true: string; false: string } }>;
}

const questionId = (index: number): string => `q${index}`;

/** Builds the request over `items`; every text passes through `mask` before it is shortened. */
export function decisionRequest(ask: DecisionAsk, items: readonly DecisionItem<DecisionUse>[], model: DecisionModel, mask: (text: string) => string): DecisionRequest {
  const question: DecisionQuestion = DECISION_QUESTIONS[ask.use];
  const { one, many, fields } = question.item;
  const texts = items.map((item: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(fields).map(([field, limit]) => [field, clip(mask(item[field]!), limit)])));
  const batched = model.itemsPerRequest > 1;
  return {
    state: { [question.subject.name]: clip(mask(ask.subject), question.subject.clip), ...(batched ? { [many]: texts } : { [one]: texts[0] }) },
    questions: Object.fromEntries(items.map((_item, index) => [questionId(index), {
      type: 'noul' as const, instructions: question.instructions(batched ? `${many}[${index}]` : one), criteria: question.criteria,
    }])),
  };
}

/** The probabilities a reply holds for `count` questions and the input tokens it names, or null where any is missing. */
export function decisionReply(reply: unknown, count: number, expectModel: string | null): { probabilities: number[]; inputTokens: number | null } | null {
  if (reply === null || typeof reply !== 'object') return null;
  const { answers, usage, model } = reply as { answers?: Record<string, { noul?: unknown } | undefined> | null; usage?: { input_tokens?: unknown } | null; model?: unknown };
  if (expectModel !== null && model !== expectModel) return null;
  const probabilities: number[] = [];
  for (let index = 0; index < count; index++) {
    const value = answers?.[questionId(index)]?.noul;
    if (typeof value !== 'number' || !(value >= 0 && value <= 1)) return null;
    probabilities.push(value);
  }
  const tokens = usage?.input_tokens;
  return { probabilities, inputTokens: typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0 ? tokens : null };
}
