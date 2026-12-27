import { HOOK_CONFIG, HOOK_HOSTS } from './hook-config.generated.js';
import { hookPayloadSessionId } from './normalize.js';

/** The session a host's marker names in this environment, which every process it starts inherits. */
const markedSession = (host: (typeof HOOK_HOSTS)[number], env: NodeJS.ProcessEnv): string | undefined =>
  Object.entries(host.environment).every(([name, value]) => env[name] === value) ? env[host.sessionIdEnv] || undefined : undefined;

/** Whether a host that marks what it starts started this process. A harness that declares no marker is not recognised. */
export const startedByHookHost = (env: NodeJS.ProcessEnv): boolean => HOOK_HOSTS.some(host => markedSession(host, env) !== undefined);

/** An inherited host marker can identify the hook only when its session matches the payload. */
export function isUnsupportedHookHost(
  installedFor: string | undefined,
  env: NodeJS.ProcessEnv,
  readPayload: () => Record<string, unknown>,
): boolean {
  const installed = installedFor !== undefined && Object.hasOwn(HOOK_CONFIG, installedFor) ? HOOK_CONFIG[installedFor] : undefined;
  return installed !== undefined && HOOK_HOSTS.some((host) => {
    if (host.capture && host.name === installedFor) return false;
    const sessionId = markedSession(host, env);
    if (sessionId === undefined) return false;
    const own = HOOK_CONFIG[host.name];
    const payload = readPayload();
    return hookPayloadSessionId(payload, installed.hookFields) === sessionId
      || (own !== undefined && hookPayloadSessionId(payload, own.hookFields) === sessionId);
  });
}
