import { emptyBody } from '../auth/members.js';
import { credentialSummary, deploymentSummary } from '../auth/operation-handler.js';
import { ok } from './scope.js';

/** `GET /api/status`: the Deployment's health, as its viewer may see it. */
export const handleStatus = deploymentSummary('status', () => undefined);

/** `POST /members/status`: the Deployment's health as a member credential reads it, over a body that is the empty object. */
export const handleMemberStatus = credentialSummary('status', emptyBody, facts => ok({ persisted: true, ...facts }));
