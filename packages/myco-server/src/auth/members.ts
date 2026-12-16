import { INVITE_CONTROLS } from '@goondocks/myco-shared/member-protocol';
import { decodeBody, type DecodedBody } from '../api/scope.js';
import { refusal, type Refusal } from '../telemetry.js';
import { firstLinkOperation } from './operation-handler.js';

/** A body that is not JSON, not an object, or carries a field: refused by name, in the `persisted` shape. */
export const emptyBodyRefusal = (body: string): Refusal | null => refusedFields(decodeBody(body));

/** Why a body is not the empty object, or null when it is. */
export function refusedFields(body: DecodedBody): Refusal | null {
  if (body.form !== 'object') return body.form === 'text' ? refusal('body must be JSON', 'parse') : refusal('body must be an object');
  const [field] = Object.keys(body.fields);
  return field === undefined ? null : refusal(`unknown field ${field}`, 'unknown_field');
}

/** Decodes the empty object; any other body is refused by name. */
export function emptyBody(body: DecodedBody): undefined | Response {
  const malformed = refusedFields(body);
  return malformed === null ? undefined : Response.json({ persisted: false, code: malformed.classifier, reason: malformed.reason });
}

/** What a member credential is told when the Deployment already has a linked admin: its GitHub account is linked by an admin now. */
export const LINK_REQUIRES_ADMIN = `this server already has an admin; ask an admin to link your GitHub account from the dashboard's ${INVITE_CONTROLS.page} page`;

/**
 * `POST /members/link-github`: the presented credential asks for a one-time key
 * that links a GitHub account to its member. Answered only while the Deployment
 * has no live admin with a GitHub account linked — the first sign-in on a fresh
 * Deployment — and refused `link_requires_admin` after, with no key written.
 * Answered once; the key is never shown again and only its digest is stored.
 */
export const handleLinkGithub = firstLinkOperation(issued => Response.json(issued === null
  ? { persisted: false, code: 'link_requires_admin', reason: LINK_REQUIRES_ADMIN }
  : { persisted: true, key: issued.key, expiresAt: issued.expiresAt }));
