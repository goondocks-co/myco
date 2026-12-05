import type { OutboundFetch } from '../../core/adapters.js';
import type { OwnerConfig } from './config.js';

/** The payload type an OAuth state carries inside its signature. */
export const OAUTH_STATE_TYP = 'oauth_state';

/** A state this server minted: a nonce, the instant it stops being accepted, and where sign-in returns the browser. */
export interface OAuthState {
  nonce: string;
  exp: number;
  /** A path on this Deployment, checked by `returnPath` before it was signed in; absent for the dashboard's start. */
  next?: string;
}

const RETURN_PATH_MAX = 512;

/**
 * The page sign-in returns to, when `value` names one of this Deployment's own dashboard pages: a path with its query
 * and anchor, resolved against `origin` and required to stay there, never under `/auth/`. Null for anything else.
 */
export function returnPath(value: string | null, origin: string): string | null {
  if (value === null || value.length > RETURN_PATH_MAX || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  let resolved: URL;
  try { resolved = new URL(value, origin); } catch { return null; }
  if (resolved.origin !== new URL(origin).origin || resolved.pathname.startsWith('/auth/')) return null;
  const path = `${resolved.pathname}${resolved.search}${resolved.hash}`;
  return path === '/' ? null : path;
}

/** The short-lived cookie holding the OAuth `state`, so the callback can prove the dance began here. */
export const OAUTH_STATE_COOKIE = '__Host-myco_oauth_state';

/** The state cookie's life. */
export const OAUTH_STATE_TTL_SECONDS = 600;

const AUTHORIZE = 'https://github.com/login/oauth/authorize';
const ACCESS_TOKEN = 'https://github.com/login/oauth/access_token';
const USER = 'https://api.github.com/user';

/** Where the browser is sent to sign in. */
export function authorizeUrl(config: OwnerConfig, redirectUri: string, state: string): string {
  const url = new URL(AUTHORIZE);
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('scope', '');
  url.searchParams.set('allow_signup', 'false');
  return url.toString();
}

/** Why a code exchange gave no token: GitHub's own error name, or the HTTP status it answered with. */
export type ExchangeRefusal = { refused: string };

/** The access token for a callback code, or what GitHub answered instead. */
export async function exchangeCode(fetchImpl: OutboundFetch, config: OwnerConfig, redirectUri: string, code: string): Promise<string | ExchangeRefusal> {
  const response = await fetchImpl(ACCESS_TOKEN, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: config.clientId, client_secret: config.clientSecret, code, redirect_uri: redirectUri }),
  });
  if (!response.ok) return { refused: `http_${response.status}` };
  const body = (await response.json().catch(() => null)) as { access_token?: unknown; error?: unknown } | null;
  if (typeof body?.access_token === 'string' && body.access_token.length > 0) return body.access_token;
  return { refused: typeof body?.error === 'string' && /^[a-z_]{1,64}$/.test(body.error) ? body.error : 'no_token' };
}

/** The authenticated GitHub identity, or null. */
export async function fetchIdentity(fetchImpl: OutboundFetch, accessToken: string): Promise<{ id: string; login: string } | null> {
  const response = await fetchImpl(USER, {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${accessToken}`, 'user-agent': 'myco-server' },
  });
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as { id?: unknown; login?: unknown } | null;
  if (typeof body?.id !== 'number' || !Number.isSafeInteger(body.id)) return null;
  return { id: String(body.id), login: typeof body.login === 'string' ? body.login : '' };
}
