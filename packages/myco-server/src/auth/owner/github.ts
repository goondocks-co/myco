import { rateLimitOf } from '@goondocks/myco-shared/github-api';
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
const USER_AGENT = 'myco-server';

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

/**
 * Why sign-in got no token or no identity: GitHub's own error name, or the HTTP status it answered with. `busy` marks
 * an answer that never took the request (a rate limit or a failure on GitHub's side), with the instant GitHub says to
 * come back when it names one.
 */
export type ExchangeRefusal = { refused: string; busy?: { until: number | null } };

/** A pause between two asks of GitHub; injected so a test waits for nothing. */
export type Wait = (ms: number) => Promise<void>;

/** The pauses before the second and the third ask of a request GitHub did not take. */
const ASK_AGAIN_AFTER_MS = [300, 900] as const;

/** The longest pause GitHub may name that is still served inside the request; a longer one is told to the person. */
const LONGEST_NAMED_PAUSE_MS = 2_000;

/**
 * One sign-in request to GitHub. A rate limit or a 5xx means GitHub did not take it, so the same request is asked
 * again, at most twice more, after the pause GitHub names when that is short. A code is spent only by a request GitHub
 * takes, so asking again costs the person nothing. https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
 */
async function ask(fetchImpl: OutboundFetch, wait: Wait, url: string, init: RequestInit): Promise<Response | { status: number; until: number | null }> {
  for (let asked = 0; ; asked += 1) {
    const response = await fetchImpl(url, init);
    const limited = await rateLimitOf(response);
    if (limited === null && response.status < 500) return response;
    const until = limited?.until ?? null;
    const named = until === null ? 0 : Math.max(0, until - Date.now());
    const pause = ASK_AGAIN_AFTER_MS[asked];
    if (pause === undefined || named > LONGEST_NAMED_PAUSE_MS) return { status: response.status, until };
    await wait(Math.max(pause, named));
  }
}

const untaken = (prefix: string, answer: { status: number; until: number | null }): ExchangeRefusal =>
  ({ refused: `${prefix}http_${answer.status}`, busy: { until: answer.until } });

/** The access token for a callback code, or what GitHub answered instead. */
export async function exchangeCode(fetchImpl: OutboundFetch, wait: Wait, config: OwnerConfig, redirectUri: string, code: string): Promise<string | ExchangeRefusal> {
  const response = await ask(fetchImpl, wait, ACCESS_TOKEN, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': USER_AGENT },
    body: JSON.stringify({ client_id: config.clientId, client_secret: config.clientSecret, code, redirect_uri: redirectUri }),
  });
  if (!(response instanceof Response)) return untaken('', response);
  if (!response.ok) return { refused: `http_${response.status}` };
  const body = (await response.json().catch(() => null)) as { access_token?: unknown; error?: unknown } | null;
  if (typeof body?.access_token === 'string' && body.access_token.length > 0) return body.access_token;
  return { refused: typeof body?.error === 'string' && /^[a-z_]{1,64}$/.test(body.error) ? body.error : 'no_token' };
}

/** The authenticated GitHub identity; null when GitHub names none for the token; a refusal when GitHub did not take the request. */
export async function fetchIdentity(fetchImpl: OutboundFetch, wait: Wait, accessToken: string): Promise<{ id: string; login: string } | ExchangeRefusal | null> {
  const response = await ask(fetchImpl, wait, USER, {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${accessToken}`, 'user-agent': USER_AGENT },
  });
  if (!(response instanceof Response)) return untaken('identity_', response);
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as { id?: unknown; login?: unknown } | null;
  if (typeof body?.id !== 'number' || !Number.isSafeInteger(body.id)) return null;
  return { id: String(body.id), login: typeof body.login === 'string' ? body.login : '' };
}
