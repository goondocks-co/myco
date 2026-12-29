import { decisionProvider, decisionUse, type DecisionProvider, type DecisionRefusal, type DecisionUse } from '@goondocks/myco-shared/vocabulary';
import type { ServerMask } from '../adapters.js';

/** How much of a text is sent: its start, and its end where `tail` is above zero. */
interface Clip { head: number; tail: number }
export interface DecisionQuestion {
  /** The question about the item named by `path`. */
  instructions: (path: string) => string;
  criteria: { true: string; false: string };
  /** The most items one question takes. */
  maxItems: number;
  /** How long the question may take, across all its requests. */
  timeoutMs: number;
  /** Set where the limit is shorter than a sound provider can need: an answer too late for this question then holds the provider for no other. */
  lateIsNoFault?: true;
  /** The text every item is judged against. */
  subject: { name: string; clip: Clip };
  /** An item is one text, or several named ones. */
  item: { one: string; many: string } & ({ clip: Clip } | { fields: Readonly<Record<string, Clip>> });
}

/** Each named question: its wording, its criteria and the text it takes, as its thresholds were measured with. */
export const DECISION_QUESTIONS = {
  prompt_notes: {
    instructions: (path) => `Would knowing \`${path}\` directly help an agent do the specific work that \`prompt\` asks for?`,
    criteria: {
      true: 'The note states a rule, decision, cause, or fix that applies to the exact task, component, or failure the prompt names, so the agent would do the work differently or sooner by knowing it.',
      false: 'The note is about the same project or a neighbouring topic but does not bear on what this prompt asks for, or the prompt does not say what the work is.',
    },
    maxItems: 10,
    // Half of Jev's answers came within 150 ms and 95 in 100 within 470 ms; a prompt's own wait is 800 ms.
    timeoutMs: 500,
    lateIsNoFault: true,
    subject: { name: 'prompt', clip: { head: 4000, tail: 2000 } },
    item: { one: 'note', many: 'notes', fields: { line: { head: 1000, tail: 0 }, body: { head: 3000, tail: 0 } } },
  },
  search_order: {
    instructions: (path) => `Does \`${path}\` contain the answer to \`question\`?`,
    criteria: {
      true: 'The passage states the fact, decision, rule, or cause that the question asks for.',
      false: 'The passage is on a related topic but does not state what the question asks for.',
    },
    maxItems: 20,
    timeoutMs: 1_500,
    subject: { name: 'question', clip: { head: 512, tail: 0 } },
    item: { one: 'passage', many: 'passages', clip: { head: 2500, tail: 0 } },
  },
  same_lesson: {
    instructions: (path) => `Do \`note\` and \`${path}\` state the same lesson, so that one note could replace both without losing anything a reader needs?`,
    criteria: {
      true: 'Both give the same rule, decision, cause or fix about the same thing, even if worded differently or one has more detail.',
      false: 'They are about the same area but each gives a rule, decision, cause or fix the other does not.',
    },
    maxItems: 7,
    timeoutMs: 3_000,
    subject: { name: 'note', clip: { head: 2500, tail: 0 } },
    item: { one: 'other', many: 'others', clip: { head: 2500, tail: 0 } },
  },
} as const satisfies Record<DecisionUse, DecisionQuestion>;

/** The most characters one question's texts hold together before they are masked and shortened. */
const DECISION_SOURCE_CHARS = 262_144;

type Questions = typeof DECISION_QUESTIONS;
export type DecisionItem<U extends DecisionUse> = { [Use in U]: Questions[Use]['item'] extends { fields: infer Fields } ? Readonly<Record<keyof Fields, string>> : string }[U];
/** One question: the text it is judged against, and the items it is asked about. */
export interface DecisionAsk<U extends DecisionUse = DecisionUse> {
  use: U;
  subject: string;
  items: readonly DecisionItem<U>[];
}

/** How a provider is asked one use, as it was measured: the items in one request, the requests open at once, and how many of the first items it judges. */
interface RequestShape { itemsPerRequest: number; requestsAtOnce: number; judges: number }

export interface DecisionModel {
  model: string;
  /** The names a reply may give the model, and whether it always gives one. */
  reply: { names: readonly string[]; always: boolean };
  shape: Readonly<Record<DecisionUse, RequestShape>>;
  usdPerMillionInputTokens: number;
}

/** The model each provider is asked, with the request shapes it was measured with and its list price. */
export const DECISION_MODELS: Readonly<Record<DecisionProvider, DecisionModel>> = {
  // https://docs.typesafe.ai/models.md
  jev: {
    model: 'jev-1.16.0', reply: { names: ['jev-1.16.0'], always: true }, usdPerMillionInputTokens: 0.042,
    shape: {
      prompt_notes: { itemsPerRequest: 10, requestsAtOnce: 1, judges: 10 },
      search_order: { itemsPerRequest: 20, requestsAtOnce: 1, judges: 20 },
      same_lesson: { itemsPerRequest: 5, requestsAtOnce: 2, judges: 7 },
    },
  },
  // https://developers.cloudflare.com/workers-ai/models/clef/
  clef: {
    model: 'clef', reply: { names: ['clef', '@cf/cloudflare/clef'], always: false }, usdPerMillionInputTokens: 0.24,
    // Clef gained nothing on a search asked about in one request, and as much from its first ten results as from twenty.
    shape: {
      prompt_notes: { itemsPerRequest: 1, requestsAtOnce: 10, judges: 10 },
      search_order: { itemsPerRequest: 1, requestsAtOnce: 10, judges: 10 },
      same_lesson: { itemsPerRequest: 1, requestsAtOnce: 10, judges: 7 },
    },
  },
};

/** The probability at which a question counts as yes, each measured with the model and request shape above. A use that only orders its items has none; where a use has limits, a provider without one is not asked it. */
const YES_AT: Readonly<Partial<Record<DecisionUse, Readonly<Partial<Record<DecisionProvider, number>>>>>> = {
  prompt_notes: { jev: 0.7 },
  same_lesson: { jev: 0.5, clef: 0.3 },
};
/** The uses something in this release acts on. */
const IN_USE: ReadonlySet<DecisionUse> = new Set<DecisionUse>(['prompt_notes', 'search_order', 'same_lesson']);

export const decisionThreshold = (use: DecisionUse, provider: DecisionProvider): number | undefined => YES_AT[use]?.[provider];
/** Whether a provider's answer to this question can be acted on. */
export const decisionMeasured = (use: DecisionUse, provider: DecisionProvider): boolean => YES_AT[use] === undefined || decisionThreshold(use, provider) !== undefined;

export const DECISION_THRESHOLDS = decisionUse.values.flatMap((use) => decisionProvider.values.flatMap((provider) => {
  const threshold = decisionThreshold(use, provider), { model, shape } = DECISION_MODELS[provider];
  return threshold === undefined ? [] : [{ use, provider, model, itemsPerRequest: shape[use].itemsPerRequest, requestsAtOnce: shape[use].requestsAtOnce, threshold, inUse: IN_USE.has(use) }];
}));

/** One item's texts by name; an item that is one text has it under no name. */
const textsOf = (item: DecisionItem<DecisionUse>): Readonly<Record<string, string>> => typeof item === 'string' ? { '': item } : item;

/** Why a question is not asked at all, or null where it may be. */
export function decisionRefusalOf(ask: DecisionAsk): DecisionRefusal | null {
  const question: DecisionQuestion = DECISION_QUESTIONS[ask.use];
  if (ask.items.length === 0) return 'no_items';
  if (ask.items.length > question.maxItems) return 'too_many_items';
  const items = ask.items.map((item) => Object.values(textsOf(item)));
  const chars = [ask.subject, ...items.flat()].reduce((sum, text) => sum + text.length, 0);
  if (chars > DECISION_SOURCE_CHARS) return 'too_long';
  return ask.subject.trim() === '' || items.some((texts) => texts.every((text) => text.trim() === '')) ? 'empty_text' : null;
}

const clip = (text: string, { head, tail }: Clip): string =>
  text.length <= head + tail ? text : tail === 0 ? text.slice(0, head) : `${text.slice(0, head)}\n[…]\n${text.slice(-tail)}`;

/** One request's body without its model name: the masked, shortened text and one question per item. */
export interface DecisionRequest {
  readonly state: Readonly<Record<string, unknown>>;
  readonly questions: Readonly<Record<string, { readonly type: 'noul'; readonly instructions: string; readonly criteria: { readonly true: string; readonly false: string } }>>;
}

const questionId = (index: number): string => `q${index}`;

/** A request a provider may be sent. `of` is the only way to make one, and takes the server's own mask. */
export class PreparedDecision {
  readonly #body: DecisionRequest;
  private constructor(body: DecisionRequest, /** How many items it asks about. */ readonly items: number, /** The text they are judged against, as sent. */ readonly subject: string) { this.#body = body; }
  get body(): DecisionRequest { return this.#body; }

  /** The requests one question takes, in item order: only its declared texts, each masked once and then shortened. */
  static of(ask: DecisionAsk, model: DecisionModel, mask: ServerMask): PreparedDecision[] {
    const question: DecisionQuestion = DECISION_QUESTIONS[ask.use];
    const { item } = question, { one, many } = item;
    const { itemsPerRequest: size, judges } = model.shape[ask.use];
    const subject = clip(mask(ask.subject), question.subject.clip);
    const texts = ask.items.slice(0, judges).map(textsOf).map((given) => 'clip' in item ? clip(mask(given['']!), item.clip)
      : Object.fromEntries(Object.entries(item.fields).map(([field, limit]) => [field, clip(mask(given[field]!), limit)])));
    return Array.from({ length: Math.ceil(texts.length / size) }, (_request, page) => {
      const items = texts.slice(page * size, (page + 1) * size);
      return new PreparedDecision({
        state: { [question.subject.name]: subject, ...(size > 1 ? { [many]: items } : { [one]: items[0] }) },
        questions: Object.fromEntries(items.map((_item, index) => [questionId(index), {
          type: 'noul' as const, instructions: question.instructions(size > 1 ? `${many}[${index}]` : one), criteria: question.criteria,
        }])),
      }, items.length, subject);
    });
  }
}

/** The probabilities a reply holds for `count` questions, or null where one is missing or it names another model or kind of answer. */
export function decisionProbabilities(reply: unknown, count: number, { reply: { names, always } }: DecisionModel): number[] | null {
  if (reply === null || typeof reply !== 'object') return null;
  const { answers, model } = reply as { answers?: Record<string, { type?: unknown; noul?: unknown } | null> | null; model?: unknown };
  if (model === undefined || model === null ? always : !names.some((name) => name === model)) return null;
  const probabilities: number[] = [];
  for (let index = 0; index < count; index++) {
    const answer = answers?.[questionId(index)];
    if (answer?.type !== 'noul' || typeof answer.noul !== 'number' || !(answer.noul >= 0 && answer.noul <= 1)) return null;
    probabilities.push(answer.noul);
  }
  return probabilities;
}

/** The most input tokens one request can have used; a reply naming more is not believed. */
const MAX_INPUT_TOKENS = 1_000_000;

/** The input tokens a reply says it used, whatever it answered, or null where it names no believable count. */
export function decisionInputTokens(reply: unknown): number | null {
  const tokens = (reply as { usage?: { input_tokens?: unknown } | null } | null | undefined)?.usage?.input_tokens;
  return typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0 && tokens <= MAX_INPUT_TOKENS ? tokens : null;
}
