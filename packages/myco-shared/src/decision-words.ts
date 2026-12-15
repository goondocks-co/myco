import type { UnknownWord } from './member-protocol.js';
import type { DecisionHold, DecisionProvider, DecisionUse } from './vocabulary.js';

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

/** What leaves the server, and to whom, when each provider answers. */
export const DECISION_PROVIDER_WORDS: Readonly<Record<DecisionProvider, { label: string; sends: string }>> = {
  jev: {
    label: 'Jev by TypeSafe',
    sends: 'The text each question is about goes to TypeSafe at api.typesafe.ai, outside this server, with stored keys and recognised secrets masked first.',
  },
  clef: {
    label: 'Clef on Workers AI',
    sends: 'The text each question is about goes to Cloudflare Workers AI in the account this server runs in, with stored keys and recognised secrets masked first.',
  },
};
