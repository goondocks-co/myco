import { retiring, type SchemaStep } from './schema-step.js';
import { NEXT_RETIRE_WORKER_TABLES } from './schema-vNEXT-retire-worker-tables.js';

const reason = 'Only registered runners report contacts and model catalogs.';
const retires = [
  ...retiring('trigger', ['machine_head_contact_insert', 'machine_head_contact_update'], reason),
  ...retiring('index', ['idx_worker_contacts_seen', 'idx_worker_model_catalogs_received'], reason),
  ...retiring('table', ['worker_contacts', 'worker_model_catalogs'], reason),
];

export const RETIRE_WORKER_TABLES_STEP: SchemaStep = {
  version: NEXT_RETIRE_WORKER_TABLES,
  statements: retires.map(({ kind, name }) => `DROP ${kind.toUpperCase()} IF EXISTS ${name}`),
  retires,
};
