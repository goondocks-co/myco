import type { TableDeclaration } from '../table-declaration.js';

export const IDENTITY_TABLES: readonly TableDeclaration[] = [
  {
    table: 'credential_lineages', owner: 'db/identity', key: ['lineage_root'],
    nature: 'derived', scope: { kind: 'deployment' },
    derivation: { inputs: ['member_credentials'], by: { kind: 'catchup', projection: 'credential_lineages' } },
    recovery: { transforms: [{ step: 'forkTenant', effect: 'reconcile', modes: ['fork'] }] },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'deployment_ownership', owner: 'db/identity', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    // A fork is a different Deployment: it has not completed Get started.
    recovery: { transforms: [{ step: 'forkTenant', effect: 'reconcile', modes: ['fork'] }] },
    export: { kind: 'carry', apply: { write: 'ownership', uncounted: true } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'deployment_ownership_audit', owner: 'db/identity', key: ['revision'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'device_decision_audit', owner: 'db/identity', key: ['request_id'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'device_requests', owner: 'db/identity', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'carriedState', effect: 'expire', modes: ['replacement', 'fork'] }] },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'enrollment_authorities', owner: 'db/identity', key: ['id'],
    nature: 'primary', scope: { kind: 'project' },
    recovery: { transforms: [{
      step: 'forkTenant', effect: 'revoke', order: 3,
      modes: ['fork'],
    }] },
    export: { kind: 'carry', apply: { write: 'insert', foreignAuthority: true } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'external_grants', owner: 'db/identity', key: ['id'],
    nature: 'primary', scope: { kind: 'project' },
    recovery: { transforms: [{
      step: 'forkTenant', effect: 'revoke', order: 5,
      modes: ['fork'],
    }] },
    export: { kind: 'carry', apply: { write: 'insert', foreignAuthority: true } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'identity_link_authorities', owner: 'db/identity', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    recovery: { transforms: [{
      step: 'forkTenant', effect: 'revoke', order: 4,
      modes: ['fork'],
    }] },
    export: { kind: 'carry', apply: { write: 'insert', foreignAuthority: true } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'identity_link_redemptions', owner: 'db/identity', key: ['key_hash'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination admits sign-ins and issues its own authority.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'member_credentials', owner: 'db/identity', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    recovery: { transforms: [{
      step: 'forkTenant', effect: 'revoke', order: 1,
      modes: ['fork'],
    }] },
    export: { kind: 'carry', apply: { write: 'insert', foreignAuthority: true } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'member_role_audit', owner: 'db/identity', key: ['member_id', 'revision'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'member_tokens', owner: 'db/schema.ts', key: ['id'],
    nature: 'local', scope: { kind: 'project' },
    export: { kind: 'destination', reason: 'The destination admits sign-ins and issues its own authority.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'members', owner: 'db/identity', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'carry', apply: { write: 'insert', foreignAuthority: true } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'project_membership_history', owner: 'db/identity', key: ['member_id', 'revision'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'carry', apply: { write: { owned: 'membership' }, uncounted: true } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'project_memberships', owner: 'db/identity', key: ['member_id', 'project_id'],
    nature: 'primary', scope: { kind: 'project' },
    export: { kind: 'carry', apply: { write: { owned: 'membership' }, uncounted: true } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'project_membership_upgrade_marks', owner: 'db/identity', key: ['subject'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'Distinct placement counts belong to the local upgrade generation.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'project_membership_upgrade_review', owner: 'db/identity', key: ['generation', 'source', 'source_key'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'Unresolved source keys belong to the local placement review.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'project_membership_upgrade', owner: 'db/identity', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'Placement resumes from this Deployment’s own checkpoint.' },
    sessionDeletion: { kind: 'none' },
  },
];
