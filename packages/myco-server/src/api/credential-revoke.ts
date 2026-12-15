import { emptyBody } from '../auth/members.js';
import { credentialOperation } from '../auth/operation-handler.js';

/** End every live token in the presented credential's lineage. */
export const handleMemberCredentialRevoke = credentialOperation('revoke', emptyBody, revoked => Response.json({ persisted: true, revoked }));
