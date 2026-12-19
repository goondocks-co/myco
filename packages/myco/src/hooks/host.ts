import { HOOK_CONFIG, HOOK_HOSTS } from './hook-config.generated.js';
import { hookPayloadSessionId } from './normalize.js';

/** An inherited host marker can identify the hook only when its session matches the payload. */
export function isUnsupportedHookHost(
  installedFor: string | undefined,
  env: NodeJS.ProcessEnv,
  readPayload: () => Record<string, unknown>,
): boolean {
  const installed = installedFor !== undefined && Object.hasOwn(HOOK_CONFIG, installedFor) ? HOOK_CONFIG[installedFor] : undefined;
  return installed !== undefined && HOOK_HOSTS.some((host) => {
    if (host.capture && host.name === installedFor) return false;
    const sessionId = env[host.sessionIdEnv];
    if (!sessionId || !Object.entries(host.environment).every(([name, value]) => env[name] === value)) return false;
    const own = HOOK_CONFIG[host.name];
    const payload = readPayload();
    return hookPayloadSessionId(payload, installed.hookFields) === sessionId
      || (own !== undefined && hookPayloadSessionId(payload, own.hookFields) === sessionId);
  });
}
