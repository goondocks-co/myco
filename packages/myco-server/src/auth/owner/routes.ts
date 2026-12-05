import { SIGN_IN_AGAIN, SIGN_IN_GITHUB_BUSY, SIGN_IN_REFUSED_BY_GITHUB, SIGN_IN_RESTART } from '@goondocks/myco-shared/setup-guidance';
import { emit } from '../../telemetry.js';
import type { AuthContext } from '../../context.js';
import { setCookie, signPayload, verifyPayload, signSession, SESSION_TTL_MS } from './cookie.js';
import { authorizeUrl, exchangeCode, fetchIdentity, OAUTH_STATE_COOKIE, OAUTH_STATE_TTL_SECONDS, OAUTH_STATE_TYP, returnPath, type ExchangeRefusal, type OAuthState } from './github.js';

const redirectUriFor = (origin: string): string => `${origin}/auth/callback`;

const stateCookie = (state: string, maxAge: number): string =>
  `${OAUTH_STATE_COOKIE}=${state}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;

/** The page a sign-in that did not finish ends on: why, and a link that starts it again for the page it was headed to. */
function restartSignIn(reason: string = SIGN_IN_RESTART.reason, next: string | null = null): Response {
  const { title } = SIGN_IN_RESTART;
  const again = next === null ? '/auth/login' : `/auth/login?next=${encodeURIComponent(next)}`;
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>:root{color-scheme:light dark}body{font:1.1rem system-ui;max-width:40rem;margin:15vh auto;padding:1.5rem}</style><main><h1>${title}</h1><p>${reason}</p><p><a href="${again}">${SIGN_IN_AGAIN}</a></p></main></html>`,
    { status: 400, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'set-cookie': stateCookie('', 0) } },
  );
}

/** What the person is told when GitHub answered a sign-in request with something other than what was asked for. */
function refusedByGitHub(refusal: ExchangeRefusal, now: number, next: string | null): Response {
  emit({ kind: 'sign_in_exchange_refused', github: refusal.refused });
  if (refusal.busy === undefined) return restartSignIn(SIGN_IN_REFUSED_BY_GITHUB(refusal.refused), next);
  const { until } = refusal.busy;
  return restartSignIn(SIGN_IN_GITHUB_BUSY(refusal.refused, until === null ? null : Math.max(1, Math.ceil((until - now) / 1000))), next);
}

/**
 * Begin sign-in: plant a random state in a short-lived cookie and send the browser to GitHub carrying the same value.
 * `?next=` names the dashboard page to return to; only a path on this Deployment is kept, inside the signed state.
 */
export async function handleLogin(request: Request, ctx: AuthContext): Promise<Response> {
  const next = returnPath(new URL(request.url).searchParams.get('next'), ctx.origin);
  const state = await signPayload<OAuthState>(ctx.config.sessionSecret, OAUTH_STATE_TYP, {
    nonce: crypto.randomUUID(),
    exp: ctx.now + OAUTH_STATE_TTL_SECONDS * 1000,
    ...(next === null ? {} : { next }),
  });
  return new Response(null, {
    status: 302,
    headers: {
      location: authorizeUrl(ctx.config, redirectUriFor(ctx.origin), state),
      'set-cookie': stateCookie(state, OAUTH_STATE_TTL_SECONDS),
    },
  });
}

/** Complete sign-in. The access token is read once for the identity and is never stored. */
export async function handleCallback(request: Request, ctx: AuthContext): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const planted = readStateCookie(request.headers.get('cookie'));
  const minted = state === null ? null : await verifyPayload<OAuthState>(ctx.config.sessionSecret, OAUTH_STATE_TYP, state, ctx.now);
  if (code === null || state === null || planted === null || planted !== state || minted === null) {
    return restartSignIn();
  }
  const next = returnPath(minted.next ?? null, ctx.origin);
  const accessToken = await exchangeCode(ctx.fetchImpl, ctx.wait, ctx.config, redirectUriFor(ctx.origin), code);
  if (typeof accessToken !== 'string') return refusedByGitHub(accessToken, ctx.now, next);
  const identity = await fetchIdentity(ctx.fetchImpl, ctx.wait, accessToken);
  if (identity === null) return new Response(null, { status: 403, headers: { 'set-cookie': stateCookie('', 0) } });
  if ('refused' in identity) return refusedByGitHub(identity, ctx.now, next);
  // The session names the account; whether that account is a member is decided on every request it makes.
  const session = await signSession(ctx.config.sessionSecret, { aud: ctx.deploymentId, sub: identity.id, login: identity.login, iat: ctx.now, exp: ctx.now + SESSION_TTL_MS });
  const headers = new Headers({ location: next ?? '/' });
  headers.append('set-cookie', setCookie(session, Math.floor(SESSION_TTL_MS / 1000)));
  headers.append('set-cookie', stateCookie('', 0));
  return new Response(null, { status: 302, headers });
}

function readStateCookie(header: string | null): string | null {
  if (header === null) return null;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${OAUTH_STATE_COOKIE}=`)) {
      const value = trimmed.slice(OAUTH_STATE_COOKIE.length + 1);
      return value.length > 0 ? value : null;
    }
  }
  return null;
}
