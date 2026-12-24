/**
 * Codex's own sign-in, approved by a person on another device.
 *
 * Its app server starts one with `account/login/start` of type `chatgptDeviceCode`, answers the page to open and the
 * code to enter there, and sends `account/login/completed` once the person has approved it or it has failed. Codex then
 * holds the login in its own home, so the home it is given here is the login's folder. The page and the code go to the
 * caller; nothing else the program writes is kept or said.
 */
import type { RunDiagnosticCode } from '@goondocks/myco-shared/run-diagnostic';
import { patternedDiagnostic } from '@goondocks/myco-shared/run-text';
import type { Launch, SignInApproval, SignInOptions, SignInResult } from '../events.js';
import { jsonLines, recordOf, startHarness, stringOf } from './stream.js';

/** The first Codex whose app server offers a device code sign-in. */
const FIRST_VERSION = [0, 118, 0] as const;
/** How long Codex waits for the person before it gives the sign-in up. */
const APPROVAL_MS = 15 * 60_000;
/** How much longer Codex is given to say so itself. */
const APPROVAL_GRACE_MS = 30_000;

const START_ID = 2;
const REQUESTS = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'myco', version: '1' } } },
  { jsonrpc: '2.0', method: 'initialized' },
  { jsonrpc: '2.0', id: START_ID, method: 'account/login/start', params: { type: 'chatgptDeviceCode' } },
] as const;

/** Keeps the login in a file of the home it is given, never in the machine's keychain. */
export const LOGIN_IN_A_FILE = { cli_auth_credentials_store: 'file' } as const;

const MAX_URL_CHARS = 2048;
const USER_CODE = /^[A-Za-z0-9][A-Za-z0-9-]{2,31}$/;

/**
 * Whether this version offers it; an early build of the first one does not. A version not read yet is no reason to say
 * so: a runner that did would pass over its own sign-in for the next login on the list each time it starts.
 */
export function offersDeviceSignIn(version: string | undefined): boolean {
  if (version === undefined) return true;
  const parts = /^(\d+)\.(\d+)\.(\d+)(-)?/.exec(version);
  if (parts === null) return false;
  const at = FIRST_VERSION.findIndex((first, index) => Number(parts[index + 1]) !== first);
  return at === -1 ? parts[4] === undefined : Number(parts[at + 1]) > FIRST_VERSION[at]!;
}

function approvalOf(result: Record<string, unknown> | null, endsAt: number): SignInApproval | null {
  const url = stringOf(result?.verificationUrl);
  const code = stringOf(result?.userCode);
  if (url === null || code === null || url.length > MAX_URL_CHARS || !USER_CODE.test(code) || !URL.canParse(url)) return null;
  const { protocol, username, password } = new URL(url);
  return protocol === 'https:' && username === '' && password === '' ? { url, code, endsAt } : null;
}

/** A refusal in Codex's words, as a code; one that gives no other reason leaves the login missing. */
const refused = (words: unknown): RunDiagnosticCode => patternedDiagnostic('codex', stringOf(words) ?? '') ?? 'login_missing';

export async function codexDeviceSignIn(launch: Launch, options: SignInOptions): Promise<SignInResult> {
  const deadline = options.within(options.signal, APPROVAL_MS + APPROVAL_GRACE_MS);
  const settings = Object.entries(LOGIN_IN_A_FILE).flatMap(([name, value]) => ['-c', `${name}=${JSON.stringify(value)}`]);
  const started = startHarness(launch.program.command, [...settings, 'app-server'], {
    cwd: options.cwd, env: launch.env, omitInherited: launch.omitInherited, signal: deadline, argv0: launch.program.argv0, converse: true,
  });
  let loginId: string | null = null;
  try {
    for (const request of REQUESTS) started.send(JSON.stringify(request));
    for await (const message of jsonLines(started.lines)) {
      if (message.id === START_ID) {
        if (message.error !== undefined) return { ok: false, code: refused(recordOf(message.error)?.message) };
        const result = recordOf(message.result);
        const approval = approvalOf(result, options.clock() + APPROVAL_MS);
        loginId = stringOf(result?.loginId);
        if (approval === null || loginId === null) return { ok: false, code: 'protocol_error' };
        options.approve(approval);
      } else if (message.method === 'account/login/completed') {
        const params = recordOf(message.params);
        const named = stringOf(params?.loginId);
        if (named !== null && named !== loginId) continue;
        return params?.success === true ? { ok: true } : { ok: false, code: refused(params?.error) };
      }
    }
    return { ok: false, code: deadline.aborted ? 'timed_out' : 'crashed' };
  } finally { await started.dispose(); }
}
