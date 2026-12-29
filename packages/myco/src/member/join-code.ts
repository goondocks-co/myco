import { connectProject } from './project-gone.js';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { INVITATION_PATH, invitationAnswer, type InvitationOffer } from '@goondocks/myco-shared/sharing';
import { terminalSafe } from '@goondocks/myco-shared/terminal-safe';
import { joinRefusal } from '@goondocks/myco-shared/member-protocol';
import type { JoinedMemberIdentity } from '@goondocks/myco-shared/member-protocol';
/**
 * Join codes — the one string that carries a Deployment and an invitation
 * together, and the exchange that turns it into a member credential.
 *
 * The shape is `https://<deployment>/join#<key>` (or `http://` on this
 * machine's loopback, where a laptop serves itself). The key rides in the URL
 * fragment, which a browser never puts on the wire: a link pasted into an
 * address bar reaches the Deployment with the secret still on the clipboard and
 * not in an access log. The origin and the credential travel together, so a
 * sandbox needs one environment variable rather than a server URL, a token and
 * a project id that have to agree.
 *
 * One form, two kinds. A person is handed a link and runs `myco login`; a
 * sandbox is handed one of its own as `MYCO_JOIN_CODE` and exchanges it on its
 * first hook. Both land here, and the Deployment spends neither for the other.
 *
 * The exchange is serialized under the registry lock, held across the network
 * call. A join code is single-use, so two hooks starting together would
 * otherwise race it: one would win and one would be told the code is spent, with
 * no credential and no capture. Here the second waits for the first, then reads
 * the membership it wrote and captures on that. Both land.
 */
import crypto from 'node:crypto';
import { credentialFetch, CredentialRedirectError } from './transport.js';
import fs from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import { getMachineId } from '../machine-id.js';
import { resolveMachineIdPath, resolveMycoHome } from '../paths/home.js';
import { memberHomeFor } from './home-for-folder.js';
import { MACHINE_IDENTITY_NOTE, rejoinHint } from '@goondocks/myco-shared/member-protocol';
import { ENROLLMENT_KEY_PATTERN, ENV_JOIN_CODE, JOIN_PATH } from './constants.js';
import { admitMemberServerUrl, memberServerDialUrl, MEMBER_SERVER_URL_RULE } from './server-url.js';
import { warmProjectContext } from './prefetch.js';
import { acquireRegistryLock, deploymentUrl, readDeploymentMembership, readRegistryEntry, writeDeploymentMembership, REGISTRY_VERSION } from './registry.js';
import { ensureMemberDir, memberRoot, readPrivateJson, writePrivateFileAtomic } from './store.js';
import { clippedRequestBudget, remainingMs, type HookBudget } from './budget.js';
import { answeredMember } from './session-owner.js';
import { memberSignedIn } from './waiting-clocks.js';

/**
 * The longest a hook waits for the one holding the registry lock, when nothing
 * bounds it more tightly. A hook that carries a budget is clipped to that
 * instead: a wait outliving the harness timeout is a wait nothing ever reads.
 */
const JOIN_WAIT_CAP_MS = 10_000;
/** How often it looks while it waits. */
const JOIN_POLL_MS = 100;

const stderr = (line: string): void => { process.stderr.write(`[myco] member: ${line}\n`); };

/** A join code split into the two halves it carries. */
export interface JoinCode {
  serverUrl: string;
  key: string;
}

/** What the Deployment answers a spent code with. */
export interface JoinAnswer extends JoinedMemberIdentity {
  /** Absent where the Deployment did not say whom it signed in. */
  memberId?: string;
  token: string;
  tokenId: string;
  expiresAt: number;
  role: string;
  projectId: string | null;
}

export type JoinCodeRefusal =
  | 'not_a_url'
  | 'not_https'
  | 'wrong_path'
  | 'no_key'
  | 'key_grammar';

/**
 * The two halves of a join code, or the name of what is wrong with it.
 *
 * Every check is on the string alone. A code that cannot be parsed never
 * reaches the network, so a typo costs no request and spends nothing.
 */
export function parseJoinCode(value: string): JoinCode | { error: JoinCodeRefusal } {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return { error: 'not_a_url' };
  }
  if (!admitMemberServerUrl(url.href)) return { error: 'not_https' };
  if (url.pathname.replace(/\/+$/, '') !== JOIN_PATH) return { error: 'wrong_path' };
  const key = url.hash.startsWith('#') ? url.hash.slice(1) : '';
  if (key.length === 0) return { error: 'no_key' };
  if (!ENROLLMENT_KEY_PATTERN.test(key)) return { error: 'key_grammar' };
  return { serverUrl: url.origin, key };
}

/** How a join code names its refusals to a person reading a terminal. */
export const JOIN_CODE_REFUSALS: Record<JoinCodeRefusal, string> = {
  not_a_url: 'that is not a URL',
  not_https: `a join link must be ${MEMBER_SERVER_URL_RULE}`,
  wrong_path: `a join link path must be ${JOIN_PATH}`,
  no_key: 'that link carries no invitation',
  key_grammar: 'that link does not carry an invitation key',
};

export type ExchangeResult =
  | { ok: true; answer: JoinAnswer }
  | Refused;

/**
 * Spend the code at the Deployment, once.
 *
 * `forProject` is the caller saying it cannot work without a bound Project — a
 * sandbox, which has no local configuration to fall back on. The Deployment then
 * refuses a code carrying none rather than answering one the caller cannot use,
 * and leaves it unspent so an operator can bind a Project and hand the same code
 * over.
 */
/** The grammar the Deployment admits a runtime label in. */
const RUNTIME_LABEL = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * A host name as a runtime label: none for an IP address, else the first DNS label with accents folded to their base
 * letters, each run of spaces a hyphen, characters outside the grammar dropped, and cut to 64. Undefined when no letter
 * or digit is left, and the join then carries no label.
 */
export function runtimeLabelOf(hostname: string): string | undefined {
  const host = hostname.trim();
  if (isIP(host.replace(/^\[|\]$/g, '')) !== 0) return undefined;
  const label = (host.split('.')[0] ?? '').normalize('NFKD').replace(/\p{M}/gu, '').replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);
  return RUNTIME_LABEL.test(label) && /[A-Za-z0-9]/.test(label) ? label : undefined;
}

/** What this computer is called wherever it asks to be let in: its runtime label, else its host name as it is. */
export const machineNameOf = (hostname: string): string => runtimeLabelOf(hostname) ?? hostname;

interface Refused { ok: false; code: string; reason: string }

/**
 * One request an invitation makes before anybody is signed in. The key travels in the body alone. An answer that is no
 * JSON object came from something in front of the Deployment, such as a proxy.
 */
async function askWithKey(
  code: JoinCode, route: string, fields: Record<string, unknown>, opts: { fetch?: typeof fetch; timeoutMs?: number },
): Promise<{ ok: true; status: number; answer: Record<string, unknown> } | Refused> {
  let response: Response;
  try {
    response = await credentialFetch(opts.fetch ?? globalThis.fetch, memberServerDialUrl(`${code.serverUrl}${route}`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // A hook is killed at its harness timeout. An exchange without a deadline of its
      // own outlives the process that started it, and the key it spent is unrecorded.
      signal: opts.timeoutMs === undefined ? undefined : AbortSignal.timeout(opts.timeoutMs),
      body: JSON.stringify({ key: code.key, ...fields }),
    });
  } catch (error) {
    return { ok: false, code: error instanceof CredentialRedirectError ? error.code : 'unreachable', reason: (error as Error).message };
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, code: 'unreadable', reason: `the Deployment answered ${response.status} with no JSON object` };
  }
  return { ok: true, status: response.status, answer: body as Record<string, unknown> };
}

/** The statuses a Deployment answers a request it does not serve with. */
const UNSERVED: ReadonlySet<number> = new Set([401, 404, 405]);
const TOO_MANY = 429;

/** How a person tries the same link once more, unless what runs this has its own command. */
export const RUN_AGAIN = 'run the same command again';

/** What an invitation offers, read without spending it. */
export async function readInvitation(code: JoinCode, opts: { fetch?: typeof fetch; timeoutMs?: number; again?: string } = {}): Promise<{ ok: true; offer: InvitationOffer } | Refused> {
  const again = opts.again ?? RUN_AGAIN, unused = 'The invitation is still unused';
  const asked = await askWithKey(code, INVITATION_PATH, {}, opts);
  if (!asked.ok) return asked.code === 'unreachable' ? { ...asked, reason: `${code.serverUrl} could not be reached: ${asked.reason}. Check the connection, then ${again}. ${unused}` } : asked;
  const read = invitationAnswer(asked.answer);
  if (read?.open === true) return { ok: true, offer: read };
  if (read !== null) return { ok: false, code: read.code, reason: read.reason };
  if (asked.answer.open === undefined && UNSERVED.has(asked.status)) return { ok: false, code: 'server_outdated', reason: `${code.serverUrl} needs a newer Myco before this one can join it. Ask an administrator to update the server, then ${again}. ${unused}` };
  if (asked.status === TOO_MANY) return { ok: false, code: 'rate_limited', reason: `${code.serverUrl} was asked too often. Wait a minute, then ${again}. ${unused}` };
  return { ok: false, code: 'unreadable', reason: `${code.serverUrl} answered ${asked.status} and did not say what joining shares. Wait a minute, then ${again}. ${unused}` };
}

export async function exchangeJoinCode(
  code: JoinCode,
  opts: { fetch?: typeof fetch; machineId?: string; runtimeKind?: string; runtimeLabel?: string; forProject?: boolean; accepted?: string; timeoutMs?: number } = {},
): Promise<ExchangeResult> {
  const asked = await askWithKey(code, '/members/join', {
    machineId: opts.machineId ?? getMachineId(),
    runtimeKind: opts.runtimeKind,
    runtimeLabel: opts.runtimeLabel,
    forProject: opts.forProject === true ? true : undefined,
    accepted: opts.accepted,
  }, opts);
  if (!asked.ok) return asked;
  const { answer, status } = asked;
  if (answer.joined !== true) {
    return { ok: false, code: terminalSafe(String(answer.code ?? 'refused')), reason: terminalSafe(String(answer.reason ?? `the Deployment answered ${status}`)) };
  }
  if (typeof answer.token !== 'string' || !MYCO_TOKENS.member.pattern.test(answer.token)) {
    return { ok: false, code: 'unreadable', reason: 'the Deployment returned an invalid member credential' };
  }
  return {
    ok: true,
    answer: {
      memberId: answeredMember(answer.memberId), token: String(answer.token), tokenId: String(answer.tokenId),
      expiresAt: Number(answer.expiresAt), role: terminalSafe(String(answer.role)),
      projectId: typeof answer.projectId === 'string' ? answer.projectId : null,
      ...(typeof answer.memberLabel === 'string' || answer.memberLabel === null ? { memberLabel: answer.memberLabel === null ? null : terminalSafe(answer.memberLabel) } : {}),
      ...(typeof answer.owner === 'boolean' ? { owner: answer.owner } : {}),
    },
  };
}

/** Record what the exchange answered: the membership always, and a project binding only when the code named a Project and a root is known. */
export function recordJoinAnswer(
  code: JoinCode | Pick<JoinCode, 'serverUrl'>, answer: JoinAnswer, opts: { mycoHome?: string; root?: string; now?: number; machineId?: string; locked?: boolean } = {},
): void {
  const now = opts.now ?? Date.now();
  const machineId = opts.machineId ?? getMachineId();
  const membership = {
    serverUrl: code.serverUrl, token: answer.token, tokenId: answer.tokenId, memberId: answer.memberId,
    expiresAt: answer.expiresAt, machineId, joinedAt: now, updatedAt: now,
  };
  if (answer.memberId !== undefined) memberSignedIn(code.serverUrl, answer.memberId, opts.mycoHome ?? resolveMycoHome());
  if (answer.projectId === null || opts.root === undefined) {
    writeDeploymentMembership(membership, { mycoHome: opts.mycoHome, locked: opts.locked });
    return;
  }
  connectProject(
    { version: REGISTRY_VERSION, ...membership, projectId: answer.projectId, root: opts.root },
    { mycoHome: opts.mycoHome ?? resolveMycoHome(), locked: opts.locked },
  );
}

/**
 * Ensure this machine holds a credential for the Deployment its join code names,
 * exchanging the code once if it does not. A no-op when `MYCO_JOIN_CODE` is
 * unset, which is every run outside a sandbox.
 *
 * The lock is held ACROSS the exchange, the way the refresh path holds it across
 * its dial. A join code is single-use: two hooks exchanging it at once would
 * leave one of them holding a refusal and no credential. Here the second waits
 * for the first, then finds what it wrote and captures on that. Both land.
 *
 * A root this home already binds to ANOTHER Deployment is left as it is and the
 * code is not presented: redeeming it would rebind the root, and every other
 * process sharing this home — a laptop whose `~/.myco` a devcontainer mounts —
 * would then capture to the code's Deployment instead of its own.
 *
 * A refusal the code cannot recover from (the invitation spent, expired,
 * revoked or unknown, or this machine's identity held by another member) is
 * recorded under the home, and later hooks name it rather than dial again.
 *
 * Everything here is spent from the hook's own budget. The exchange carries a
 * deadline and the wait is clipped to what the hook has left, so neither
 * outlives the process the harness is about to kill — a wait that outlives its
 * hook is a wait whose answer nobody reads.
 */
export async function ensureJoinedFromCode(
  opts: {
    env?: NodeJS.ProcessEnv; mycoHome?: string; root?: string; fetch?: typeof fetch;
    now?: () => number; machineId?: string; budget?: HookBudget;
    waitMs?: number; sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const raw = (opts.env ?? process.env)[ENV_JOIN_CODE]?.trim();
  if (!raw) return;
  const parsed = parseJoinCode(raw);
  if ('error' in parsed) {
    stderr(`${ENV_JOIN_CODE} — ${JOIN_CODE_REFUSALS[parsed.error]}; no capture`);
    return;
  }
  const mycoHome = opts.mycoHome ?? memberHomeFor(opts.root ?? process.cwd(), opts.env).home;
  if (settled(parsed, mycoHome, opts.root)) return;
  const machineId = opts.machineId ?? getMachineId();
  const refused = readJoinRefusal(parsed, machineId, mycoHome);
  if (refused !== null) {
    stderr(`${refusalLine(refused, mycoHome)} (recorded ${new Date(refused.refusedAt).toISOString()}; not retried)`);
    return;
  }

  const lock = acquireRegistryLock(mycoHome);
  if (!lock.acquired) {
    await awaitJoin(parsed, mycoHome, opts);
    return;
  }
  let joined: { serverUrl: string; token: string; projectId: string } | null = null;
  try {
    // Re-read inside the lock: a hook that held it before this one may already have joined.
    if (settled(parsed, mycoHome, opts.root)) return;
    const exchange = await exchangeJoinCode(parsed, {
      fetch: opts.fetch, machineId, runtimeKind: 'sandbox', forProject: true,
      timeoutMs: opts.budget === undefined ? undefined : clippedRequestBudget(opts.budget).requestTimeoutMs,
    });
    if (!exchange.ok) {
      const refusal: JoinRefusal = { code: exchange.code, reason: exchange.reason, serverUrl: parsed.serverUrl, machineId, refusedAt: opts.now?.() ?? Date.now() };
      if (terminalJoinRefusal(exchange.code)) writeJoinRefusal(parsed, refusal, mycoHome);
      stderr(refusalLine(refusal, mycoHome));
      return;
    }
    recordJoinAnswer(parsed, exchange.answer, {
      mycoHome, root: opts.root, now: opts.now?.() ?? Date.now(), machineId, locked: true,
    });
    if (exchange.answer.projectId !== null && opts.root !== undefined) {
      joined = { serverUrl: parsed.serverUrl, token: exchange.answer.token, projectId: exchange.answer.projectId };
    }
  } finally {
    lock.lock.release();
  }
  // The session this hook starts is served the Project's whole block: it is cached now, inside the hook's budget.
  if (joined !== null) {
    try { await warmProjectContext(joined, { mycoHome, fetch: opts.fetch, budget: opts.budget, now: opts.now }); }
    catch (error) { stderr(`Project context warmup failed: ${error instanceof Error ? error.message : String(error)}`); }
  }
}

/** Where this home stands for a join code at `root`. */
type JoinState = { state: 'joined' } | { state: 'absent' } | { state: 'elsewhere'; boundTo: string };

/**
 * Whether this machine already holds what a hook at `root` needs, from the
 * Deployment the code names.
 *
 * A project binding is what `resolveCredential` reads, and `writeRegistryEntry`
 * writes the membership and the binding as two separate renames — so a reader
 * that stops at the membership can return between them and find no binding. When
 * a root is known this asks for the binding; the membership alone answers only
 * where there is no project to bind. A binding to another Deployment is not
 * this code's membership, and is named as such.
 */
function joinState(code: JoinCode, mycoHome: string, root: string | undefined): JoinState {
  if (root === undefined) return readDeploymentMembership(code.serverUrl, mycoHome) !== null ? { state: 'joined' } : { state: 'absent' };
  const entry = readRegistryEntry(root, mycoHome);
  if (entry === null) return { state: 'absent' };
  return deploymentUrl(entry.serverUrl) === deploymentUrl(code.serverUrl) ? { state: 'joined' } : { state: 'elsewhere', boundTo: entry.serverUrl };
}

/** True when nothing is left to redeem: the root is joined to the code's Deployment, or to another one, which is said and left alone. */
function settled(code: JoinCode, mycoHome: string, root: string | undefined): boolean {
  const held = joinState(code, mycoHome, root);
  if (held.state === 'elsewhere') {
    stderr(`${ENV_JOIN_CODE} names ${code.serverUrl}, but ${root} is joined to ${held.boundTo} under ${mycoHome}; the code is not redeemed. `
      + 'Give the sandbox a MYCO_HOME of its own');
  }
  return held.state !== 'absent';
}

/** The Deployment's refusals a retry of the same code, from the same identity, cannot turn into a membership. */
const terminalJoinRefusal = joinRefusal.select({
  identity_claimed: true, enrollment_unknown: true, enrollment_used: true, enrollment_expired: true,
  enrollment_revoked: true, enrollment_no_project: false, sharing_unaccepted: false, sharing_changed: false,
});

/** A refusal recorded so later hooks do not dial the Deployment with the same code again. */
export interface JoinRefusal {
  code: string;
  reason: string;
  serverUrl: string;
  machineId: string;
  refusedAt: number;
}

const JOIN_REFUSALS_DIRNAME = 'join-refusals';

/** Where a home records the join refusals no retry can change. */
export function joinRefusalsDir(mycoHome: string): string {
  return path.join(memberRoot(mycoHome), JOIN_REFUSALS_DIRNAME);
}

/** Forget every recorded join refusal, so the next hook presents its code again. True when there was a record to forget. */
export function clearJoinRefusals(mycoHome: string): boolean {
  const dir = joinRefusalsDir(mycoHome);
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

/** The record for this code from this identity: a new identity, or a new code, is asked afresh. */
function joinRefusalPath(code: JoinCode, machineId: string, mycoHome: string): string {
  const key = crypto.createHash('sha256').update(`${deploymentUrl(code.serverUrl)}\n${code.key}\n${machineId}`).digest('hex').slice(0, 32);
  return path.join(joinRefusalsDir(mycoHome), `${key}.json`);
}

export function readJoinRefusal(code: JoinCode, machineId: string, mycoHome: string): JoinRefusal | null {
  const read = readPrivateJson<JoinRefusal>(joinRefusalPath(code, machineId, mycoHome));
  return read.ok ? read.value : null;
}

function writeJoinRefusal(code: JoinCode, refusal: JoinRefusal, mycoHome: string): void {
  const file = joinRefusalPath(code, refusal.machineId, mycoHome);
  ensureMemberDir(path.dirname(file), mycoHome);
  writePrivateFileAtomic(file, `${JSON.stringify(refusal)}\n`);
}

/** The one line a refusal is told in, with the remedy where there is one. */
function refusalLine(refusal: JoinRefusal, mycoHome: string): string {
  if (refusal.code === 'identity_claimed') {
    return `join code refused (identity_claimed): this machine's identity ${refusal.machineId} already belongs to another member of ${refusal.serverUrl}. `
      + `A sandbox needs an identity of its own: run it with its own MYCO_HOME holding a distinct machine_id (this process reads ${resolveMachineIdPath()}). `
      + `If this machine is that member's, ${rejoinHint(refusal.serverUrl)}. ${MACHINE_IDENTITY_NOTE}. `
      + `To present this code again, delete ${joinRefusalsDir(mycoHome)} (\`myco member leave --purge\` does too) and the next hook asks again; no capture`;
  }
  return `join code refused (${refusal.code}) — ${refusal.reason}; no capture`;
}

/**
 * Wait for the hook holding the lock to finish, up to the hook's own budget.
 *
 * The deadline reads the wall clock, never the caller's injected one. An
 * injected clock stamps records and can stand still; a wait measured on a clock
 * that stands still never ends.
 */
async function awaitJoin(
  code: JoinCode, mycoHome: string,
  opts: { root?: string; waitMs?: number; budget?: HookBudget; sleep?: (ms: number) => Promise<void> },
): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const budgeted = opts.budget === undefined ? JOIN_WAIT_CAP_MS : Math.max(0, remainingMs(opts.budget));
  const window = Math.min(opts.waitMs ?? JOIN_WAIT_CAP_MS, budgeted);
  const deadline = Date.now() + window;
  while (Date.now() < deadline) {
    await sleep(JOIN_POLL_MS);
    if (settled(code, mycoHome, opts.root)) return;
  }
  stderr('another hook is still redeeming the join code; no capture this time');
}
