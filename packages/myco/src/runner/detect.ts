import { STORED_SIGN_IN_HINT, type OfferUnavailableReason, type RunnerSignInSource, type HarnessSignInFailure } from '@goondocks/myco-shared/runner-fleet';
import { codexInstallationRefusal } from '@goondocks/myco-shared/setup-guidance';
/**
 * Which harnesses this machine has, and which of them are logged in.
 *
 * Local files and local processes only. Nothing here reaches the network, and
 * no registry answers whether a harness is authenticated: the published agent
 * registry carries no credential field at all, so a probe is always of the tool
 * itself. `myco doctor` reads the same manifest and the same probes, so an
 * operator's report and a worker's offer cannot disagree.
 *
 * A probe never prints a credential. It answers whether one is present.
 */
import { execFile, execFileSync } from '@goondocks/myco-shared/child-process';
import { findProgram, findProgramAsync } from '../utils/find-program.js';
import { programNamedBy, startable, startRefusal } from '../utils/startable.js';
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { credentialFile, harnessById, HARNESSES, offerable, withoutOmitted, type Harness } from './harnesses.js';
import { spawnOwnedGroup, type OwnedProcess } from './process-group.js';
import { runnerRequest, runnerRequestSignal } from './request.js';
import type { ProfileCapability } from '@goondocks/myco-shared/execution-profile';
import type { CodexInstallationContext, CodexInstallationVerdict } from '@myco/runner/drivers/codex.js';

export interface DetectedHarness {
  id: string;
  installed: boolean;
  authenticated: boolean;
  error?: string;
  unavailableReason?: OfferUnavailableReason;
  /** Why the runner refuses to launch this agent from where it is installed, in the operator's words. */
  installationRefusal?: string;
  signInSource?: RunnerSignInSource;
  /** The agent's own version, as its CLI prints it; absent where it printed none this worker can read. */
  version?: string;
}

export interface OfferedHarness extends DetectedHarness {
  signInFailure?: HarnessSignInFailure;
  profile: ProfileCapability;
}

/**
 * The environment every probe runs under: this process's own, passed explicitly.
 *
 * A probe must resolve a binary against the PATH this process actually holds,
 * because that is the PATH a driver's `spawn` resolves the harness against. The
 * two are not the same by default — a synchronous child inherits the environment
 * the process STARTED with, while an asynchronous one reads it as it stands — so
 * a probe left to the default answers for a PATH the launch no longer uses, and
 * a worker can refuse to offer a harness it would spawn without trouble, or
 * offer one it cannot find. `tests/member/worker-claim-wire.test.ts` holds the
 * two together.
 */
const probeEnv = (): NodeJS.ProcessEnv => process.env;
const PROBE_TIMEOUT_MS = 10_000;
export const HARNESS_DETECTION_MAX_MS = 2 * PROBE_TIMEOUT_MS;
export const HARNESS_DETECTION_TTL_MS = 30_000;
export const HARNESS_LOGIN_RECHECK_MS = 5 * 60_000;

/** Where this harness's binary is, or null when the machine has none. */
export function locate(binary: string, env: NodeJS.ProcessEnv = probeEnv()): string | null {
  return findProgram(binary, env);
}

/** A file that exists and holds at least one of the keys a login writes. An empty file is a logged-out file. */
function fileHolds(at: string | null, requires: readonly string[]): boolean {
  if (at === null) return false;
  try { return holdsCredentials(readFileSync(at, 'utf8'), requires); } catch (error) {
    if (ABSENT_PATH_CODES.includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

function holdsCredentials(content: string, requires: readonly string[]): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { return false; }
  if (parsed === null || typeof parsed !== 'object') return false;
  const held = parsed as Record<string, unknown>;
  if (Object.keys(held).length === 0) return false;
  if (requires.length === 0) return true;
  return requires.some((key) => held[key] !== undefined && held[key] !== null && held[key] !== '');
}

function commandSucceeds(binary: string, args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  try {
    const program = startable(binary, args, env);
    execFileSync(program.command, program.args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: PROBE_TIMEOUT_MS, env });
    return true;
  } catch {
    return false;
  }
}

function authenticated(harness: Harness, env: NodeJS.ProcessEnv): boolean {
  const probe = harness.credential;
  if (probe.kind === 'command') return commandSucceeds(harness.binary, probe.args, withoutOmitted(env, harness.omitInherited));
  const file = credentialFile(harness, env);
  return fileHolds(file, probe.requires);
}

/** An installed agent that no run could start, whatever its sign-in. */
const unstartable = (id: string, refusal: string): DetectedHarness =>
  ({ id, installed: true, authenticated: false, unavailableReason: 'installation_refused', installationRefusal: refusal });

/** Every harness this machine has, with whether each is logged in, for synchronous diagnostic callers. */
export function detectHarnesses(only?: readonly string[], env: NodeJS.ProcessEnv = probeEnv()): DetectedHarness[] {
  const wanted = only === undefined || only.length === 0 ? null : new Set(only);
  const out: DetectedHarness[] = [];
  for (const harness of HARNESSES) {
    if (wanted !== null && !wanted.has(harness.id)) continue;
    const at = locate(harness.binary, env), installed = at !== null;
    try { if (at !== null) programNamedBy(at); } catch (error) {
      out.push(unstartable(harness.id, error instanceof Error ? error.message : String(error)));
      continue;
    }
    try { out.push({ id: harness.id, installed, authenticated: installed && authenticated(harness, env) }); }
    catch (error) { out.push({ id: harness.id, installed, authenticated: false, error: error instanceof Error ? error.message : String(error) }); }
  }
  return out;
}

/** The folder name a preflight judges a run's Codex home by, inside the runner's run folder. */
export const CODEX_HOME_NAME = 'codex-home';

export interface RunnerHarnessPreflight {
  harnesses: readonly DetectedHarness[];
  codex: CodexInstallationVerdict;
}

/** Advisory detection under the service's PATH and the same containment predicate as a run. */
export async function runnerHarnessPreflight(env: NodeJS.ProcessEnv, ctx: CodexInstallationContext, deps: {
  detect?: (env: NodeJS.ProcessEnv) => readonly DetectedHarness[];
  locate?: typeof locate;
  sandboxHolds?: (installed: string, env: NodeJS.ProcessEnv) => Promise<boolean>;
} = {}): Promise<RunnerHarnessPreflight> {
  const { codexDriver, codexInstallationVerdict, codexSandboxHolds } = await import('@myco/runner/drivers/codex.js');
  const codex = harnessById(codexDriver.id)!;
  const harnesses = deps.detect === undefined ? detectHarnesses(undefined, env) : deps.detect(env);
  const installed = harnesses.some((harness) => harness.id === codex.id && harness.installed && harness.unavailableReason !== 'installation_refused')
    ? (deps.locate ?? locate)(codex.binary, env) : null;
  const verdict = codexInstallationVerdict(installed, ctx);
  const held = installed === null || !verdict.ok || await (deps.sandboxHolds ?? codexSandboxHolds)(installed, env);
  return { harnesses, codex: held ? verdict : { ok: false, directory: installed, rule: 'windows-sandbox' } };
}

/**
 * The detected agents with Codex marked unavailable where the runner would refuse to launch it from its install,
 * by the same verdict a run's launch applies, so no offer names an agent the runner would not start.
 */
export async function withInstallationVerdicts(detected: readonly DetectedHarness[], env: NodeJS.ProcessEnv, ctx: CodexInstallationContext,
  deps: Pick<NonNullable<Parameters<typeof runnerHarnessPreflight>[2]>, 'locate' | 'sandboxHolds'> = {}): Promise<DetectedHarness[]> {
  let refusal: string | null;
  try {
    const { codex } = await runnerHarnessPreflight(env, ctx, { detect: () => detected, ...deps });
    refusal = codex.ok ? null : codexInstallationRefusal(codex.directory, codex.rule);
  } catch (error) {
    refusal = `Myco can't read where Codex is installed: ${error instanceof Error ? error.message : String(error)}`;
  }
  const { codexDriver } = await import('@myco/runner/drivers/codex.js');
  return refusal === null ? [...detected] : detected.map(harness => harness.id !== codexDriver.id || !harness.installed ? harness
    : { ...harness, authenticated: false, unavailableReason: 'installation_refused', installationRefusal: refusal });
}

/** A bounded local probe; its output is never logged. */
function probeCommand(binary: string, args: readonly string[], signal?: AbortSignal, env = probeEnv()): Promise<string | null> {
  if (signal?.aborted === true) return Promise.resolve(null);
  return new Promise((resolve) => {
    const program = startable(binary, args, env);
    execFile(program.command, program.args, { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, env, signal }, (error, stdout) => {
      resolve(error === null ? stdout : null);
    });
  });
}

async function fileHoldsAsync(at: string | null, requires: readonly string[]): Promise<boolean> {
  if (at === null) return false;
  try { return holdsCredentials(await readFile(at, 'utf8'), requires); } catch (error) {
    if (ABSENT_PATH_CODES.includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

/** What a file probe reads of a credential file. */
export interface DetectionMode {
  /** False limits a file probe to whether the file exists and is non-empty; its bytes are never read. */
  credentialBytes: boolean;
  /** True asks each installed agent its version in the background, for a worker that stops its probes as it ends. */
  versions?: boolean;
  /** Where an agent is installed; the search path by default. */
  find?: typeof findProgramAsync;
}

const READ_CREDENTIAL_BYTES: DetectionMode = { credentialBytes: true };
const ABSENT_PATH_CODES: readonly string[] = ['ENOENT', 'ENOTDIR'];

/** A credential file that exists as a regular file with content, decided from its metadata alone. */
async function fileNonEmpty(at: string | null): Promise<boolean> {
  if (at === null) return false;
  try {
    const found = await stat(at);
    return found.isFile() && found.size > 0;
  } catch (error) {
    if (ABSENT_PATH_CODES.includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

/** The first version token an agent CLI prints for `--version`: `2.1.3 (Claude Code)` is 2.1.3, `codex-cli 0.50.0` is 0.50.0. */
const VERSION_TOKEN = /\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.]+)?/;
const MAX_VERSION_CHARS = 64;

/** The version an agent CLI printed, or undefined where it printed nothing that reads as one. */
function agentVersionOf(printed: string | null): string | undefined {
  const token = printed === null ? undefined : VERSION_TOKEN.exec(printed)?.[0];
  return token === undefined || token.length > MAX_VERSION_CHARS ? undefined : token;
}

/**
 * Each installed binary's version, asked once per file as it stands on disk: an upgrade replaces the file and is asked
 * again. A probe runs in the background as a process group of its own, stopped with its helpers when the runner request timeout
 * passes or the worker stops it; until it answers, the binary has no version.
 */
const versions = new Map<string, { version: string | undefined } | 'asking'>();
const probes = new Set<OwnedProcess>();
let probesStopping = new AbortController();
const MAX_VERSION_OUTPUT_CHARS = 4096;

function askVersion(at: string, key: string): void {
  versions.set(key, 'asking');
  void runnerRequest((signal) => readVersion(at, signal), probesStopping.signal)
    .catch(() => undefined)
    .then((version) => { versions.set(key, { version }); });
}

async function readVersion(at: string, signal: AbortSignal): Promise<string | undefined> {
  // Its input is closed: an agent that reads its input for a session reads none and ends, rather than waiting out the probe.
  const owned = spawnOwnedGroup(at, ['--version'], { env: probeEnv(), stdio: ['ignore', 'pipe', 'ignore'] }, signal);
  probes.add(owned);
  let printed = '';
  owned.child.stdout?.setEncoding('utf8');
  owned.child.stdout?.on('data', (chunk: string) => { if (printed.length < MAX_VERSION_OUTPUT_CHARS) printed += chunk; });
  try {
    const code = await owned.exit.catch(() => -1);
    return code === 0 ? agentVersionOf(printed) : undefined;
  } finally { probes.delete(owned); }
}

/** Stop every version probe still running, its helpers included, and wait until they are gone. */
export async function stopVersionProbes(): Promise<void> {
  probesStopping.abort();
  probesStopping = new AbortController();
  await Promise.all([...probes].map((owned) => owned.dispose().catch(() => undefined)));
}

/** The binary's version where its probe has answered; otherwise undefined, with a probe started if none is asking. */
async function knownVersion(at: string, ask: boolean): Promise<string | undefined> {
  let key: string;
  try {
    const found = await stat(at);
    key = `${at}\u0000${found.mtimeMs}\u0000${found.size}`;
  } catch { return undefined; }
  const held = versions.get(key);
  if (held === undefined && ask) askVersion(at, key);
  return typeof held === 'object' ? held.version : undefined;
}

/**
 * Worker detection leaves the event loop free for leases, requests and shutdown. An agent's version is offered once a
 * background probe has read it: detection never waits on it.
 */
export async function detectHarnessesAsync(only?: readonly string[], signal?: AbortSignal, mode: DetectionMode = READ_CREDENTIAL_BYTES): Promise<DetectedHarness[]> {
  const wanted = only === undefined || only.length === 0 ? null : new Set(only);
  return Promise.all(HARNESSES.filter((harness) => wanted === null || wanted.has(harness.id)).map(async (harness) => {
    const at = await (mode.find ?? findProgramAsync)(harness.binary, probeEnv(), runnerRequestSignal(signal, PROBE_TIMEOUT_MS));
    const installed = at !== null;
    if (!installed) return { id: harness.id, installed, authenticated: false };
    try {
      const refusal = await startRefusal(at, runnerRequestSignal(signal, PROBE_TIMEOUT_MS));
      if (refusal !== null) return unstartable(harness.id, refusal);
    } catch (error) { return { id: harness.id, installed, authenticated: false, error: error instanceof Error ? error.message : String(error) }; }
    const version = knownVersion(at, mode.versions === true);
    const withVersion = async (detected: DetectedHarness): Promise<DetectedHarness> => {
      const known = await version;
      return known === undefined ? detected : { ...detected, version: known };
    };
    try {
      const probe = harness.credential;
      const authenticated = probe.kind === 'command'
        ? await probeCommand(harness.binary, probe.args, signal, withoutOmitted(probeEnv(), harness.omitInherited)) !== null
        : mode.credentialBytes ? await fileHoldsAsync(credentialFile(harness), probe.requires) : await fileNonEmpty(credentialFile(harness));
      return withVersion({ id: harness.id, installed, authenticated });
    } catch (error) { return withVersion({ id: harness.id, installed, authenticated: false, error: error instanceof Error ? error.message : String(error) }); }
  }));
}

/**
 * One worker's coalesced detection snapshot; invalidation also refuses results from an older in-flight probe. `judge`
 * reads every harness in the snapshot, the ones whose sign-in is held as well, for whether it can be launched at all: a
 * refused installation wins over a sign-in held as missing, since signing in would not make it run.
 */
export function harnessDetection(options: { detect: (excluded: readonly string[]) => Promise<DetectedHarness[]>; clock: () => number;
  judge?: (detected: readonly DetectedHarness[]) => Promise<DetectedHarness[]> }): {
  read: () => Promise<DetectedHarness[]>;
  invalidate: () => void;
  loginMissing: (id: string, source?: RunnerSignInSource) => void;
  /** The provider took this machine's own sign-in, so one held as missing is looked at again now. */
  loginAccepted: (id: string) => void;
} {
  const signedOut = new Map<string, { until: number; source: RunnerSignInSource; detected: DetectedHarness }>();
  let generation = 0;
  let snapshot: { at: number; detected: DetectedHarness[] } | null = null;
  let pending: { generation: number; work: Promise<DetectedHarness[]> } | null = null;
  return {
    async read() {
      for (;;) {
        if (snapshot !== null && options.clock() - snapshot.at < HARNESS_DETECTION_TTL_MS) return snapshot.detected;
        if (pending === null) {
          const revision = generation;
          const excluded = [...signedOut].filter(([, held]) => options.clock() < held.until).map(([id]) => id);
          const work = options.detect(excluded).then(async (fresh) => {
            const combined = [...fresh, ...excluded.map(id => signedOut.get(id)!.detected)];
            const detected = options.judge === undefined ? combined : await options.judge(combined);
            if (revision === generation) {
              for (const harness of detected) {
                const held = signedOut.get(harness.id);
                if (held === undefined) continue;
                if (harness.unavailableReason === 'installation_refused') signedOut.delete(harness.id);
                else if (!fresh.some(found => found.id === harness.id)) continue;
                else if (held.source === 'stored' || harness.authenticated) signedOut.delete(harness.id);
                else {
                  harness.unavailableReason = 'login_missing';
                  signedOut.set(harness.id, { until: options.clock() + HARNESS_LOGIN_RECHECK_MS, source: held.source, detected: harness });
                }
              }
              snapshot = { at: options.clock(), detected };
            }
            return detected;
          }).finally(() => { pending = null; });
          pending = { generation: revision, work };
        }
        const held = pending;
        const detected = await held.work;
        if (held.generation === generation) return detected;
      }
    },
    invalidate() { generation += 1; snapshot = null; },
    loginMissing(id, source = 'own') {
      const known = snapshot?.detected.find(harness => harness.id === id);
      signedOut.set(id, { until: options.clock() + HARNESS_LOGIN_RECHECK_MS, source,
        detected: { ...known, id, installed: known?.installed ?? true, authenticated: false, unavailableReason: 'login_missing', ...(source === 'stored' ? { signInSource: source } : {}) } });
      generation += 1; snapshot = null;
    },
    loginAccepted(id) {
      if (signedOut.get(id)?.source !== 'own') return;
      signedOut.delete(id);
      generation += 1; snapshot = null;
    },
  };
}

/**
 * Report installation and sign-in for agents that can be held to a run.
 */
export function offerOf(detected: readonly DetectedHarness[]): { offered: OfferedHarness[]; withheld: string[] } {
  const holdable = (found: DetectedHarness): boolean => {
    const harness = harnessById(found.id);
    return harness !== null && offerable(harness);
  };
  return {
    offered: detected.flatMap((found) => {
      const harness = harnessById(found.id);
      return harness !== null && offerable(harness) ? [{ id: found.id, installed: found.installed, authenticated: found.authenticated, ...(found.version === undefined ? {} : { version: found.version }), ...(found.unavailableReason === undefined ? {} : { unavailableReason: found.unavailableReason, signInFailure: {
        name: harness.name, source: found.signInSource ?? 'own', hint: found.unavailableReason === 'installation_refused' ? (found.installationRefusal ?? '').slice(0, MAX_SIGN_IN_HINT_CHARS) : found.signInSource === 'stored'
          ? STORED_SIGN_IN_HINT : ((process.platform === 'darwin' ? harness.signInHint.darwin : undefined) ?? harness.signInHint.default).replaceAll('{runner}', 'this runner'),
      } }), profile: harness.profile }] : [];
    }),
    withheld: detected.filter((found) => found.authenticated && !holdable(found)).map((found) => found.id),
  };
}

/** The longest remedy a Deployment keeps from an offer. */
const MAX_SIGN_IN_HINT_CHARS = 512;

/** Why a logged-in harness whose runs cannot be held is not offered, in the operator's words. */
export const WITHHELD_REASON = 'its own configuration would approve a run\'s calls unasked, and a run cannot be given one of its own';

/** Why a harness the manifests do not offer is given no run, in the operator's words. */
export const NOT_OFFERED_REASON = 'this version of Myco does not run work on it yet';

/** Why this worker gives a harness it has a driver for no run. */
export const unofferedReason = (harness: Harness): string => (harness.offered ? WITHHELD_REASON : NOT_OFFERED_REASON);
