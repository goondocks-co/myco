/**
 * `GET /api/attention`: what an administrator should act on (Today's "Needs you").
 *
 * Admin only, by the route's declared authority: every item is about the Deployment's own operation, which only an
 * administrator can change.
 */
import { deploymentOperation } from '../auth/operation-handler.js';
import { ok } from './scope.js';

export const handleAttention = deploymentOperation('attention', () => undefined, ok);
