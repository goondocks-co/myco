import type { TableDeclaration } from '../table-declaration.js';

export const RUNNERS_TABLES: readonly TableDeclaration[] = [
  {
    table: 'legacy_contact_exports', owner: 'db/runners', key: ['object_key'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'legacy_worker_audit', owner: 'db/schema-v81.ts', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'machine_capture_heads', owner: 'db/runners', key: ['machine_id', 'agent_json'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['sessions'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'trigger', follows: ['sessions'] }] },
  },
  {
    table: 'machine_harness_reports', owner: 'db/runners', key: ['machine_id', 'harness'],
    nature: 'local', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'machine_head', owner: 'db/runners', key: ['machine_id'],
    nature: 'local', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_audit', owner: 'db/runners', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_contact_hour', owner: 'db/runners', key: ['hour', 'runner_id'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_contacts', owner: 'db/runs/contact-writes.ts', key: ['runner_id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{
      step: 'carriedState', effect: 'clear', order: 1,
      modes: ['replacement', 'fork'],
    }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_credentials', owner: 'db/runners', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    recovery: { transforms: [{
      step: 'forkTenant', effect: 'revoke', order: 2,
      modes: ['fork'],
    }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_head', owner: 'db/runners', key: ['runner_id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'forkTenant', effect: 'reconcile', modes: ['fork'] }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_metadata_audit', owner: 'db/runners', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_model_catalogs', owner: 'db/runners', key: ['runner_id', 'harness'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{
      step: 'carriedState', effect: 'clear', order: 3,
      modes: ['replacement', 'fork'],
    }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_observations', owner: 'db/runners', key: ['runner_id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{
      step: 'carriedState', effect: 'clear', order: 2,
      modes: ['replacement', 'fork'],
    }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_signin_audit', owner: 'db/runners', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_update_audit', owner: 'db/runners', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_update_reports', owner: 'db/runners', key: ['runner_id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{
      step: 'carriedState', effect: 'clear', order: 5,
      modes: ['replacement', 'fork'],
    }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runner_update_requests', owner: 'db/runners', key: ['runner_id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{
      step: 'carriedState', effect: 'clear', order: 4,
      modes: ['replacement', 'fork'],
    }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'runners', owner: 'db/runners', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
];
