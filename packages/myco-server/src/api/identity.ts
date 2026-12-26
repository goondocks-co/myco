import { AUTH_SETUP_CODES } from '@goondocks/myco-shared/member-protocol';
import { IDENTITY_LINK_KEY_PATTERN, type IdentityLinkRefusal } from '../auth/identity-link.js';
import { accountOperation } from '../auth/operation-handler.js';
import { clearCookie } from '../auth/owner/cookie.js';
import { badRequest, ok } from './scope.js';

/**
 * `GET /auth/me`: the signed-in account, and the member it is linked to, or null. A linked member with no name yet
 * takes the account's GitHub login as its name here, the first read a sign-in makes.
 */
export const handleMe = accountOperation('me', () => undefined, ok);

const STATUS: Record<IdentityLinkRefusal, number> = { denied: 400, identity_taken: 409, account_removed: 403, member_linked: 409, member_revoked: 403, link_requires_admin: 403 };
const CODE: Record<IdentityLinkRefusal, string> = { denied: 'link_denied', identity_taken: 'identity_taken', account_removed: 'account_removed', member_linked: 'member_linked', member_revoked: 'member_revoked', link_requires_admin: 'link_requires_admin' };

/**
 * `POST /auth/link {key[, confirm]}`: without `confirm`, the member a live key
 * names, so the page can show whom the account is about to be connected to;
 * with `confirm: true`, the spend that binds the signed-in account to that
 * member. The account is the session's, never the body's.
 */
export const handleLink = accountOperation('link', (body) => {
  if (body.form !== 'object') return badRequest('body must be a JSON object');
  const { key, confirm } = body.fields;
  return typeof key === 'string' && IDENTITY_LINK_KEY_PATTERN.test(key) ? { key, confirm: confirm === true } : badRequest('key must be a link key');
}, (result) => {
  if (result.refused) return Response.json({ error: result.ownerless ? AUTH_SETUP_CODES.ownerLinkDenied : CODE[result.refused] }, { status: STATUS[result.refused] });
  return ok(result.linked ? { linked: true, member: result.linked } : { preview: { member: result.preview } });
});

/** `POST /auth/logout`: clears the session cookie, for an account no member is linked to any longer as well. */
export const handleLogout = accountOperation('signOut', () => undefined, () => new Response(null, { status: 204, headers: { 'set-cookie': clearCookie() } }));
