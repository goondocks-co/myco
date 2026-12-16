import type { OutboundFetch } from '../../core/adapters.js';
import type { githubInstallationReader } from '../../core/github-app.js';
import type { OwnerConfig } from './config.js';
import { SESSION_TTL_MS, signPayload, signSession, verifyPayload } from './cookie.js';
import { authorizeUrl, exchangeCode, fetchIdentity, OAUTH_STATE_TTL_SECONDS, OAUTH_STATE_TYP, returnPath, type ExchangeRefusal, type OAuthState } from './github.js';

/** Everything an exchange with GitHub is made with. Anyone may ask for one, so an operation answers only what its caller may see. */
export interface SignInExchange {
  config: OwnerConfig;
  /** Asks GitHub with the App's key, which the reader keeps to itself. */
  githubInstallation: ReturnType<typeof githubInstallationReader>;
  fetchImpl: OutboundFetch;
  now: number;
  /** The request's own origin, the OAuth redirect URI is built from it so one deployment never redirects to another. */
  origin: string;
  deploymentId: string;
}

const redirectUriFor = (origin: string): string => `${origin}/auth/callback`;

/** Why GitHub did not complete the exchange, and how long it asked for: null seconds where it is busy and names no time. */
const refusedByGitHub = ({ refused, busy }: ExchangeRefusal, now: number, next: string | null) => ({
  kind: 'refused' as const, refused, next,
  busy: busy && { seconds: busy.until === null ? null : Math.max(1, Math.ceil((busy.until - now) / 1000)) },
});

export const signInOperations = {
  /** A signed state to plant in the browser, and where GitHub is asked. Only a page of this Deployment is kept to return to. */
  async begin({ config, origin, now }: SignInExchange, { next }: { next: string | null }) {
    const page = returnPath(next, origin);
    const state = await signPayload<OAuthState>(config.sessionSecret, OAUTH_STATE_TYP, {
      nonce: crypto.randomUUID(),
      exp: now + OAUTH_STATE_TTL_SECONDS * 1000,
      ...(page === null ? {} : { next: page }),
    });
    return { state, location: authorizeUrl(config, redirectUriFor(origin), state) };
  },
  /** Exchanges GitHub's code for a signed session, only in the browser its state was planted in. The access token is read once for the identity and is never stored. */
  async complete({ config, fetchImpl, origin, now, deploymentId }: SignInExchange, { code, state, planted }: { code: string | null; state: string | null; planted: string | null }) {
    const minted = state === null ? null : await verifyPayload<OAuthState>(config.sessionSecret, OAUTH_STATE_TYP, state, now);
    if (code === null || planted === null || planted !== state || minted === null) return { kind: 'restart' as const };
    const next = returnPath(minted.next ?? null, origin);
    const accessToken = await exchangeCode(fetchImpl, config, redirectUriFor(origin), code);
    if (typeof accessToken !== 'string') return refusedByGitHub(accessToken, now, next);
    const identity = await fetchIdentity(fetchImpl, accessToken);
    if (identity === null) return { kind: 'unnamed' as const };
    if ('refused' in identity) return refusedByGitHub(identity, now, next);
    // The session names the account; whether that account is a member is decided on every request it makes.
    return { kind: 'session' as const, next, session: await signSession(config.sessionSecret, { aud: deploymentId, sub: identity.id, login: identity.login, iat: now, exp: now + SESSION_TTL_MS }) };
  },
  /** What GitHub says now of one installation of this Deployment's App, read with the App's key alone. */
  installation: async ({ githubInstallation }: SignInExchange, { installationId }: { installationId: number }) =>
    ({ installationId, answer: await githubInstallation(installationId) }),
};
