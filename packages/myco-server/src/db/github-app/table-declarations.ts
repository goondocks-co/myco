import type { TableDeclaration } from '../table-declaration.js';

export const GITHUB_APP_TABLES: readonly TableDeclaration[] = [
  {
    table: 'github_app_accounts', owner: 'db/github-app', key: ['account_id'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
];
