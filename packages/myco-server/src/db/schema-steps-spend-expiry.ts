import { spendAttemptInsertTrigger } from './runs/admission.js';
import { reaching, retiring, type SchemaStep } from './schema-step.js';
import { NEXT_SPEND_EXPIRY } from './schema-vNEXT-spend-expiry.js';

const insert = spendAttemptInsertTrigger();

export const SPEND_EXPIRY_STEP: SchemaStep = {
  version: NEXT_SPEND_EXPIRY,
  statements: [`DROP TRIGGER IF EXISTS ${insert.name}`, insert.sql],
  retires: retiring('trigger', [insert.name], 'Spend expiry looks up each due attempt by its full key.'),
  reaches: reaching([insert.table], 'Each attempt insert expires one page of settled spend.'),
};
