import { SIGN_IN_AGAIN, SIGN_IN_GITHUB_BUSY, SIGN_IN_REFUSED_BY_GITHUB, SIGN_IN_RESTART } from '@goondocks/myco-shared/setup-guidance';
import { emit } from '../../telemetry.js';
import { signInOperation } from '../operation-handler.js';
import { setCookie, SESSION_TTL_MS } from './cookie.js';
import { OAUTH_STATE_COOKIE, OAUTH_STATE_TTL_SECONDS } from './github.js';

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

/**
 * Begin sign-in: plant a random state in a short-lived cookie and send the browser to GitHub carrying the same value.
 * `?next=` names the dashboard page to return to; only a path on this Deployment is kept, inside the signed state.
 */
export const handleLogin = signInOperation('begin', ({ searchParams }) => ({ next: searchParams.get('next') }), ({ state, location }) =>
  new Response(null, { status: 302, headers: { location, 'set-cookie': stateCookie(state, OAUTH_STATE_TTL_SECONDS) } }));

/** Complete sign-in: a session for the account GitHub named, or a page saying why there is none. Every outcome clears the state cookie. */
export const handleCallback = signInOperation('complete', ({ searchParams, planted }) => ({ code: searchParams.get('code'), state: searchParams.get('state'), planted }), (outcome) => {
  switch (outcome.kind) {
    case 'restart': return restartSignIn();
    case 'unnamed': return new Response(null, { status: 403, headers: { 'set-cookie': stateCookie('', 0) } });
    case 'refused': {
      const { refused, busy, next } = outcome;
      emit({ kind: 'sign_in_exchange_refused', github: refused });
      return restartSignIn(busy === undefined ? SIGN_IN_REFUSED_BY_GITHUB(refused) : SIGN_IN_GITHUB_BUSY(refused, busy.seconds), next);
    }
    case 'session': {
      const headers = new Headers({ location: outcome.next ?? '/' });
      headers.append('set-cookie', setCookie(outcome.session, Math.floor(SESSION_TTL_MS / 1000)));
      headers.append('set-cookie', stateCookie('', 0));
      return new Response(null, { status: 302, headers });
    }
  }
});
