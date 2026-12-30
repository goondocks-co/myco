/**
 * `GET /api/signals`: the open signals of the Deployment, or with `?project=` of one project's repository, each with how it
 * stands. Admin only, by the route's declared authority: every one is about the Deployment's own operation.
 */
import { deploymentOperation } from '../auth/operation-handler.js';
import { ok } from './scope.js';

export const handleSignals = deploymentOperation('signals', () => undefined, ok);
