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
export const DECISION_USE_WORDS: Readonly<Record<DecisionUse, string>> = { prompt_notes: 'Notes for a prompt' };

const SENT = 'For notes for a prompt: the prompt’s start and end, and each note’s one line and the start of its body. Stored keys and recognised secrets are masked first.';

/** What leaves the server, and to whom, when each provider answers. */
export const DECISION_PROVIDER_WORDS: Readonly<Record<DecisionProvider, { label: string; sends: string }>> = {
  jev: {
    label: 'Jev by TypeSafe',
    sends: `What a question sends goes to TypeSafe at api.typesafe.ai, outside this server. ${SENT}`,
  },
  clef: {
    label: 'Clef on Workers AI',
    sends: `What a question sends goes to Workers AI in the Cloudflare account this server runs in. ${SENT}`,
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
