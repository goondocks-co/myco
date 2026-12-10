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
    const sessionId = env[host.sessionIdEnv];
    return !!sessionId && Object.entries(host.environment).every(([name, value]) => env[name] === value)
      && hookPayloadSessionId(readPayload(), installed.hookFields) === sessionId;
  });
}
