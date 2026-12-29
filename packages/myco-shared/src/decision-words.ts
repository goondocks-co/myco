import type { DecisionState, ReceivedDecisionState } from './decision-contract.js';
import type { UnknownWord } from './member-protocol.js';
import type { SecretSlotName } from './secret-slots.js';
import { decisionHold, decisionProvider, decisionStanding, decisionUse, type DecisionHold, type DecisionProvider, type DecisionUse } from './vocabulary.js';

/** The provider that answers with a stored key, and the slot holding it. */
export const KEYED_DECISION_MODEL = { provider: 'jev', slot: 'typesafe' } as const satisfies { provider: DecisionProvider; slot: SecretSlotName };

export const DECISION_HOLD_WORDS: Readonly<Record<DecisionHold, string>> = {
  removed: 'its key was removed',
  refused: 'it refused the stored key',
  not_api_key: 'the stored key is a subscription token, not an API key',
  unreadable: 'this server can’t read its stored keys',
  rate_limited: 'it asked this server to slow down',
  quota: 'its daily allowance is used up',
  unreachable: 'it did not answer',
  failed: 'it answered with something Myco can’t use',
};

export const decisionHoldWords = (reason: DecisionHold | UnknownWord): string =>
  typeof reason === 'string' ? DECISION_HOLD_WORDS[reason] : reason.text;

/** What each question decides, as a person reads it. */
export const DECISION_USE_WORDS: Readonly<Record<DecisionUse, string>> = {
  prompt_notes: 'Notes for a prompt',
  search_order: 'Best search result first',
  same_lesson: 'A saved note that is already there',
};

/** How each decision did when it was tested with the model and request it uses, December 2026. */
export const DECISION_TESTS: Readonly<Record<DecisionUse, Readonly<Record<DecisionProvider, string>>>> = {
  prompt_notes: {
    jev: 'Tested on 60 real prompts: it gave 39 notes and 67% were directly useful, against 146 notes and 13% by closeness alone.',
    clef: 'Only Jev by TypeSafe is asked about this. Where it can’t answer, notes are picked by closeness.',
  },
  search_order: {
    jev: 'Tested on 113 real questions: the right note came first 62 times, against 49 in the usual order.',
    clef: 'Tested on 113 real questions: the right note came first 56 times, against 49 in the usual order.',
  },
  same_lesson: {
    jev: 'Tested on pairs of notes already judged: it caught 26 of 70 repeats, and wrongly flagged 7 of 972 others. It misses more than it wrongly flags, on purpose.',
    clef: 'Tested on pairs of notes already judged: it caught 31 of 70 repeats, and wrongly flagged 8 of 972 others. It misses more than it wrongly flags, on purpose.',
  },
};

const sent = (results: number, prompt = ''): string => `${prompt}For a search: its words, and the start of each of the first ${results} results. For a saved note: the start of that note and of the closest ones already there. Stored keys and recognised secrets are masked first.`;

/** What leaves the server, and to whom, when each provider answers. */
export const DECISION_PROVIDER_WORDS: Readonly<Record<DecisionProvider, { label: string; sends: string }>> = {
  jev: {
    label: 'Jev by TypeSafe',
    sends: `What a question sends goes to TypeSafe at api.typesafe.ai, outside this server. ${sent(20, 'For a prompt a person writes: the prompt, and the start of each of the ten notes and plans search finds for it. ')}`,
  },
  clef: {
    label: 'Clef on Workers AI',
    sends: `What a question sends goes to Workers AI in the Cloudflare account this server runs in. ${sent(10)}`,
  },
};

type Served<T> = T extends string ? string : T extends readonly (infer Item)[] ? Served<Item>[] : T extends object ? { [Key in keyof T]: Served<T[Key]> } : T;

/** A served state with each closed word read: one this build does not know is kept as its own text. */
export const receiveDecisionState = (served: Served<DecisionState>): ReceivedDecisionState => ({
  ...served,
  answering: served.answering === null ? null : decisionProvider.decode(served.answering),
  askedAgain: served.askedAgain === null ? null : decisionProvider.decode(served.askedAgain),
  providers: served.providers.map((row) => ({ ...row, id: decisionProvider.decode(row.id), standing: decisionStanding.decode(row.standing),
    hold: row.hold === null ? null : { ...row.hold, reason: decisionHold.decode(row.hold.reason) } })),
  thresholds: served.thresholds.map((row) => ({ ...row, use: decisionUse.decode(row.use), provider: decisionProvider.decode(row.provider) })),
  spend: { ...served.spend, rows: served.spend.rows.map((row) => ({ ...row, use: decisionUse.decode(row.use), provider: decisionProvider.decode(row.provider) })) },
});
