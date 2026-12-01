import { retiring, type SchemaStep } from './schema-step.js';
import { NEXT_UNUSED_INDEX_RETIREMENT } from './schema-vNEXT-unused-index-retirement.js';

const indexes = [
  ...retiring('index', ['idx_events_token'], 'Credential attribution uses the token-leading idx_events_token_only.'),
  ...retiring('index', ['idx_raw_resources_identity'], 'Resource lookups use the project, kind and resource prefix of the primary key.'),
  ...retiring('index', ['idx_raw_resources_owner'], 'Member foreign keys have dedicated indexes and no read uses this owner ordering.'),
  ...retiring('index', ['idx_archive_bundles_archive'], 'The unique constraint on project and archive key supplies the same index.'),
];

export const UNUSED_INDEX_RETIREMENT_STEPS: readonly SchemaStep[] = [{
  version: NEXT_UNUSED_INDEX_RETIREMENT,
  statements: indexes.map(({ name }) => `DROP INDEX IF EXISTS ${name}`),
  retires: indexes,
}];
