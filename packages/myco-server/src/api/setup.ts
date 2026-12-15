import { deploymentSummary } from '../auth/operation-handler.js';
import { ok } from './scope.js';

/** `GET /api/setup`: Get started, as its viewer's own steps stand. */
export const handleSetup = deploymentSummary('setup', () => undefined,
  answer => answer === null ? Response.json({ error: 'role_changed' }, { status: 409 }) : ok(answer));
