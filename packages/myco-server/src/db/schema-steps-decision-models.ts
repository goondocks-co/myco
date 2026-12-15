import { decisionProvider, decisionUse, recordedDecisionHold } from '@goondocks/myco-shared/vocabulary';
import type { SchemaStep } from './schema-step.js';
import { NEXT_DECISION_MODELS } from './schema-vNEXT-decision-models.js';

const list = (values: readonly string[]) => values.map(value => `'${value}'`).join(', ');
const provider = `provider TEXT NOT NULL CHECK(provider IN (${list(decisionProvider.values)}))`;

export const DECISION_MODELS_STEP: SchemaStep = {
  version: NEXT_DECISION_MODELS,
  statements: [
    `CREATE TABLE IF NOT EXISTS decision_provider_holds (
      ${provider}, reason TEXT NOT NULL CHECK(reason IN (${list(recordedDecisionHold.values)})),
      key_generation TEXT NOT NULL, failures INTEGER NOT NULL CHECK(failures>=0), since INTEGER NOT NULL, retry_at INTEGER,
      PRIMARY KEY(provider)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS decision_hour (
      hour INTEGER NOT NULL, decision_use TEXT NOT NULL CHECK(decision_use IN (${list(decisionUse.values)})), ${provider}, model TEXT NOT NULL,
      requests INTEGER NOT NULL, items INTEGER NOT NULL, input_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL, unmeasured INTEGER NOT NULL,
      PRIMARY KEY(hour,decision_use,provider,model)) WITHOUT ROWID`,
  ],
};
