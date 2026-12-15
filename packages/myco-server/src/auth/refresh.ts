import { refusedFields } from './members.js';
import { credentialOperation } from './operation-handler.js';

/**
 * `POST /tokens/refresh`: the presented token asks for its successor. The credential is the whole of the request, so a
 * Project named beside it changes nothing. A refusal is 200 `{refreshed:false, code, reason[, refreshAfter]}`; a success
 * is 200 `{refreshed:true, token, tokenId, expiresAt, refreshAfter}`.
 */
export const handleRefresh = credentialOperation('refresh', body => ({ malformed: refusedFields(body) }), result => Response.json(result));
