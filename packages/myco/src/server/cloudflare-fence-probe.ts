import { z } from 'zod';
import { CLOUDFLARE_UPDATE_COMMAND } from './cloudflare-update-receipt.js';

const FENCE_PROBE_TIMEOUT_MS = 20_000;
const FENCE_PROBE_INTERVAL_MS = 3_000;
const unavailable = z.object({ error: z.literal('unavailable') });

export async function cloudflareFenceReading(url: string | undefined, fetchImpl = fetch): Promise<{
  kind: 'normal' | 'fenced' | 'unreadable'; description: string;
}> {
  if (url === undefined) return { kind: 'unreadable', description: 'no hostname is recorded' };
  let description = 'the hostname could not be reached';
  try {
    const login = new URL('/auth/login', url);
    const response = await fetchImpl(login, {
      redirect: 'manual', headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(FENCE_PROBE_TIMEOUT_MS),
    });
    description = `HTTP ${response.status}`;
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location !== null) {
      const target = new URL(location, login);
      description += ` redirect to ${target.origin}`;
      if (response.status === 302 && target.origin === 'https://github.com' && target.pathname === '/login/oauth/authorize') {
        return { kind: 'normal', description };
      }
    }
    if (response.status === 503 && response.headers.has('retry-after') && unavailable.safeParse(await response.json()).success) {
      return { kind: 'fenced', description };
    }
  } catch {
    // Report the observed status without disclosing response bodies, URLs or request errors.
  }
  return { kind: 'unreadable', description };
}

export async function verifyCloudflareFence(url: string | undefined, fetchImpl: typeof fetch | undefined,
  sleep: (ms: number) => Promise<unknown> = ms => Bun.sleep(ms),
): Promise<'fenced' | 'normal' | { issue: string }> {
  const first = await cloudflareFenceReading(url, fetchImpl);
  if (first.kind === 'unreadable') return { issue: first.description };
  await sleep(FENCE_PROBE_INTERVAL_MS);
  const second = await cloudflareFenceReading(url, fetchImpl);
  return first.kind === second.kind ? first.kind : { issue: `${first.description}, then ${second.description}` };
}

export function cloudflareFenceProbeFailure(observed: string): string {
  return `Could not verify the Worker's write fence (${observed}). No maintenance claim is held by this update. Configure GitHub sign-in, allow this machine through any access gate in front of the hostname, and check network access. Then run ${CLOUDFLARE_UPDATE_COMMAND}.`;
}
