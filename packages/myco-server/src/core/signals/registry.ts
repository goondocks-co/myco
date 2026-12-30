import type { SignalKind } from '@goondocks/myco-shared/signals';
import type { Declared } from './contract.js';
import { BUDGET_SIGNALS } from './declared/budget.js';
import { CAPTURE_SIGNALS } from './declared/capture.js';
import { DATABASE_SIGNALS } from './declared/database.js';
import { KEY_SIGNALS } from './declared/keys.js';
import { LEARNING_SIGNALS } from './declared/learning.js';
import { PEOPLE_SIGNALS } from './declared/people.js';
import { REPOSITORY_SIGNALS } from './declared/repositories.js';
import { RUNNER_SIGNALS } from './declared/runners.js';
import { SERVER_SIGNALS } from './declared/server.js';

/** Every signal, in the order they are told. A kind no area declares does not compile. */
export const SIGNALS: Declared<SignalKind> = {
  ...SERVER_SIGNALS, ...KEY_SIGNALS, ...DATABASE_SIGNALS, ...CAPTURE_SIGNALS, ...RUNNER_SIGNALS, ...BUDGET_SIGNALS, ...LEARNING_SIGNALS, ...REPOSITORY_SIGNALS, ...PEOPLE_SIGNALS,
};

export const SIGNAL_KINDS = Object.keys(SIGNALS) as SignalKind[];
