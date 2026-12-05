import { LOCAL_OWNER_NEXT } from '@goondocks/myco-shared/setup-guidance';
/**
 * Sign-in that sets itself up: a GitHub App registered from a manifest, by
 * the operator's own machine, and installed as the Deployment's secrets.
 *
 * The dashboard signs users in through GitHub's web flow, which needs a client
 * id and secret held by the Deployment and a callback URL registered on
 * GitHub for the Deployment's host. GitHub creates such an app from a manifest
 * in one click: this module serves the manifest form on a loopback listener,
 * receives the temporary code GitHub redirects back with, converts it into the
 * app's credentials, and hands them to the target — the Worker's secrets on
 * Cloudflare, or the native volume's secrets. Nothing here is
 * relayed through a server Myco runs; the app belongs to the operator or the
 * organization they name.
 *
 * The app is public. GitHub lets only members of the owning account authorize
 * a private app, and authorization is the sign-in flow — a private app would
 * sign in its owner and nobody else. Because it is public, anyone can install
 * it: the Deployment reads a repository only through an installation whose
 * account an admin approved. Deployment membership independently controls who
 * may sign in.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { GITHUB_APP_PERMISSIONS, githubAppAccess, ownerOf, type GitHubAppIdentity, type GitHubAppOwner } from '@goondocks/myco-shared/github-app';
import { APP_NAME_MAX, defaultAppName as appNameFor, GITHUB_APP_INSTALLED_PATH, GITHUB_APP_SETUP_PATH, githubAppPages, INSTALL_WORDS, keyImportCommand, ownerWords } from '@goondocks/myco-shared/github-app-setup';
import { installStep, keyImportStep, normalizeAppKey, proveAppKey } from './github-app-key.js';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { isIP } from 'node:net';
import path from 'node:path';
import fs, { existsSync } from 'node:fs';
import { isPrivateMode } from '@myco/member/store.js';
import { atomicWriteFileSync, syncDirectoryForDurability } from '@myco/utils/atomic-write.js';
import { PROTOCOL_HEADER } from '@goondocks/myco-shared/member-protocol';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { LocalVolume } from '@myco/server/local-volume.js';
import { withCloudflareOperation } from '@myco/server/cloudflare-operation.js';
import { ensureCommandDir, operationWranglerRunner, missingDeploymentRecordMessage, deploymentRecordPath, putWorkerSecrets, readDeploymentRecord, updateDeploymentRecord, workerSecretNames, type DeploymentRecord } from './cloudflare.js';
import type { CommandRunner } from './runner.js';
import { configureLocalSignIn, localDeploymentPresent, readLocalSecrets, resolveLocalPaths, type LocalDeploymentPaths } from './local.js';
import { composeRetiredMessage, retiredComposeBundle } from './targets.js';
import { localOwnerLinked } from './local-owner.js';
import { carriedNative } from './local-run.js';

const LOOPBACK = '127.0.0.1';
const GITHUB_API = 'https://api.github.com';
const GITHUB_AUTHORIZE = 'https://github.com/login/oauth/authorize';
/** How long the operator has to click before the command gives up. */
export const REGISTRATION_TIMEOUT_MS = 10 * 60_000;
/** The verify probe: attempts and the pause between them, for a Worker whose secrets are still propagating. */
export const VERIFY_ATTEMPTS = 6;
export const VERIFY_PAUSE_MS = 5_000;

export interface GitHubAppManifest {
  name: string;
  url: string;
  redirect_url: string;
  callback_urls: string[];
  setup_url: string;
  setup_on_update: true;
  public: true;
  default_permissions: typeof GITHUB_APP_PERMISSIONS;
}

/** Conversion credentials; the webhook secret is discarded. */
export interface RegisteredApp {
  clientId: string;
  clientSecret: string;
  privateKey?: string;
  privateKeyPem?: string;
  slug: string;
  htmlUrl: string;
  name: string;
  ownerLogin: string | null;
  /** The owning account as GitHub's conversion named it, by numeric id; null when GitHub named none or the App was supplied by hand. */
  owner?: GitHubAppOwner | null;
}

export type SignInTarget =
  | { kind: 'cloudflare'; record: DeploymentRecord; mycoHome?: string }
  | { kind: 'local'; paths: LocalDeploymentPaths };

export interface RegisterOptions {
  /** The Deployment's public URL; its origin is the callback host. */
  url: string;
  /** The organization to own the app; the operator's own account when absent. */
  org?: string;
  name?: string;
  existing?: Pick<RegisteredApp, 'clientId' | 'clientSecret'>;
  privateKeyPem?: string;
  readPrivateKey?: () => Promise<string>;
  target: SignInTarget;
  runner?: CommandRunner;
  fetchImpl?: typeof fetch;
  /** Opens the manifest page in the operator's browser; false means the page must be opened by hand. */
  openUrl?: (url: string) => void | boolean | Promise<void | boolean>;
  log?: (line: string) => void;
  timeoutMs?: number;
  /** The local port to listen on; 0 lets the system choose. */
  port?: number;
}

export interface RegistrationResult {
  app: Pick<RegisteredApp, 'slug' | 'htmlUrl' | 'name' | 'clientId' | 'ownerLogin'>;
  callbackUrl: string;
  repositoryAccess?: 'instructions' | 'installed';
  signInInstalled?: true;
  verified: VerifyResult;
}

export class RegistrationRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistrationRefused';
  }
}

/** A callback URL uses https, or plain http to a loopback literal. */
export function isDeploymentUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && isLoopbackHost(url.hostname);
}

function isLoopbackHost(host: string): boolean {
  return host === '[::1]' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
}

/**
 * Public sign-in and read-only repository access. GitHub returns a person to the setup address after they install the
 * App or change its repositories. The manifest names no webhook: GitHub requires a delivery URL with any webhook
 * setting, and an app registered without one delivers none.
 * https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 */
export function manifestFor(opts: { url: string; name: string; redirectUrl: string }): GitHubAppManifest {
  const origin = new URL(opts.url).origin;
  return {
    name: opts.name,
    url: origin,
    redirect_url: opts.redirectUrl,
    callback_urls: [`${origin}/auth/callback`],
    setup_url: `${origin}${GITHUB_APP_INSTALLED_PATH}`,
    setup_on_update: true,
    public: true,
    default_permissions: GITHUB_APP_PERMISSIONS,
  };
}

/** The name a new App is registered under: derived from the Deployment's address, and this machine's name for a loopback one. */
export const defaultAppName = async (url: string, machineHostname: string = hostname()): Promise<string> => (await appNameFor(url, machineHostname))!;

/** Where the manifest form posts: the operator's account, or the organization named. */
export function manifestFormAction(org: string | undefined, state: string): string {
  const base = org === undefined ? 'https://github.com/settings/apps/new' : `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new`;
  return `${base}?state=${encodeURIComponent(state)}`;
}

const escapeHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const PAGE_HEAD = '<body style="font-family:system-ui;margin:3rem auto;max-width:36rem;line-height:1.5">';

/** The page the browser opens: what the App may do, and one form whose button sends the manifest to GitHub. */
export function manifestPage(manifest: GitHubAppManifest, action: string): string {
  return [
    '<!doctype html><meta charset="utf-8"><title>Register Myco’s GitHub App</title>', PAGE_HEAD,
    `<h1>Register the GitHub App for ${escapeHtml(manifest.url)}</h1>`,
    '<p>Myco signs people in with this App, and reads repositories through it.</p>',
    `<p>${escapeHtml(INSTALL_WORDS.reads)} It reads a repository only once it is installed on that repository’s account, which comes next.</p>`,
    '<p>GitHub shows the App it is about to create. Confirm it there.</p>',
    `<form method="post" action="${escapeHtml(action)}">`,
    `<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">`,
    '<button type="submit">Create the App on GitHub</button></form>',
  ].join('\n');
}

/**
 * The page GitHub's registration returns to: the App exists. Its install link waits for the terminal, which prints it
 * once the server holds the App's key and can answer GitHub's return.
 */
export function installPage(app: Pick<RegisteredApp, 'name' | 'slug' | 'owner'>): string {
  const owner = app.owner ?? null;
  return [
    `<!doctype html><meta charset="utf-8"><title>${escapeHtml(app.name)} is registered</title>`, PAGE_HEAD,
    `<h1>${escapeHtml(app.name)} is registered</h1>`,
    `<p>Return to the terminal. Once this server holds the App’s key, it prints the link that installs the App${owner === null ? '' : ` on ${escapeHtml(ownerWords(owner))}`} so Myco can read the repositories your Projects use.</p>`,
    `<p>${escapeHtml(INSTALL_WORDS.reads)}</p>`,
  ].join('\n');
}

/** GitHub drops a submitted registration when it first asks the person to confirm who they are. */
const MANIFEST_LOST = 'If GitHub asks you to confirm your identity and then shows an empty "Create GitHub App" form, it dropped the registration: run the command again and it goes through.';
const RETURN_PAGE = '<!doctype html><meta charset="utf-8"><title>Return to the terminal</title><body style="font-family:system-ui;margin:3rem auto;max-width:36rem"><h1>Return to the terminal.</h1><p>It reports what GitHub answered.</p>';
const NOT_FOUND_PAGE = '<!doctype html><meta charset="utf-8"><title>Not found</title>';
const OPENED_ONCE_PAGE = '<!doctype html><meta charset="utf-8"><title>Already opened</title><body style="font-family:system-ui;margin:3rem auto;max-width:36rem"><h1>This page was already opened once.</h1><p>Run the command again for a fresh one.</p>';

/** Convert the temporary code GitHub redirected with into the app's credentials. */
export async function convertManifestCode(code: string, fetchImpl: typeof fetch = fetch): Promise<RegisteredApp> {
  const res = await fetchImpl(`${GITHUB_API}/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: { accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
  });
  if (res.status !== 201) throw new RegistrationRefused(`GitHub did not convert the registration (HTTP ${res.status})`);
  const body = await res.json().catch(() => { throw new RegistrationRefused('GitHub returned invalid registration JSON; no credentials were installed. Run myco server github-app again.'); }) as { client_id?: unknown; client_secret?: unknown; slug?: unknown; html_url?: unknown; name?: unknown; pem?: unknown; owner?: unknown } | null;
  if (body === null || typeof body !== 'object' || typeof body.client_id !== 'string' || typeof body.client_secret !== 'string' || typeof body.slug !== 'string' || typeof body.html_url !== 'string' || typeof body.name !== 'string') {
    throw new RegistrationRefused('GitHub answered the registration without the app credentials');
  }
  const owner = ownerOf(body.owner);
  const login = body.owner !== null && typeof body.owner === 'object' ? Reflect.get(body.owner, 'login') : undefined;
  return { clientId: body.client_id, clientSecret: body.client_secret, privateKeyPem: typeof body.pem === 'string' ? body.pem : undefined, slug: body.slug, htmlUrl: body.html_url, name: body.name,
    ownerLogin: owner?.login ?? (typeof login === 'string' ? login : null), owner };
}

/** Install infrastructure App credentials through the target's protected writer. */
export async function installSignInSecrets(target: SignInTarget, app: Pick<RegisteredApp, 'clientId' | 'clientSecret' | 'privateKey'>, runner?: CommandRunner): Promise<void> {
  if (target.kind === 'local') {
    return configureLocalSignIn(target.paths, async (install) => { install(app); });
  }
  if (target.kind === 'cloudflare') {
    await putWorkerSecrets({ accountId: target.record.accountId, workerName: target.record.workerName, runner, mycoHome: target.mycoHome }, { GITHUB_CLIENT_ID: app.clientId, GITHUB_CLIENT_SECRET: app.clientSecret, ...(app.privateKey === undefined ? {} : { GITHUB_APP_PRIVATE_KEY: app.privateKey }) });
    return;
  }
}

export type VerifyResult = { ok: true } | { ok: false; reason: string; pendingStart?: true; notChecked?: true };

/**
 * Observe the server's GitHub authorization redirect, including the expected
 * client id and callback. Retry while a Worker's secrets reach its edges.
 * A completed OAuth round trip requires a sign-in by the user.
 */
export async function verifySignIn(url: string, clientId: string, deps: { fetchImpl?: typeof fetch; attempts?: number; pauseMs?: number } = {}): Promise<VerifyResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const attempts = deps.attempts ?? VERIFY_ATTEMPTS;
  const origin = new URL(url).origin;
  let last: VerifyResult = { ok: false, reason: 'not attempted' };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, deps.pauseMs ?? VERIFY_PAUSE_MS));
    last = await probeSignIn(origin, clientId, fetchImpl);
    if (last.ok) return last;
  }
  return last;
}

/**
 * Whether the Deployment at `url` signs in with GitHub now: its `/auth/login` redirects to GitHub's authorize page with a
 * client id and its own callback. Owner setup asks this before it mints a link that sign-in must then confirm.
 */
export async function signInConfigured(url: string, fetchImpl: typeof fetch = fetch): Promise<VerifyResult> {
  return probeSignIn(new URL(url).origin, null, fetchImpl);
}

export type SignInState =
  | { kind: 'configured'; clientId: string }
  | { kind: 'absent' | 'unavailable'; reason: string };

/** Only sign_in_unconfigured proves absence; a valid GitHub redirect identifies configured sign-in. */
export async function signInState(url: string, fetchImpl: typeof fetch = fetch, clientId: string | null = null): Promise<SignInState> {
  const origin = new URL(url).origin;
  let res: Response;
  try {
    res = await fetchImpl(`${origin}/auth/login`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    return { kind: 'unavailable', reason: `${origin} did not answer: ${err instanceof Error ? err.message : String(err)}` };
  }
  const wrongAddress: SignInState = { kind: 'unavailable', reason: `${origin}: this address doesn't answer as a Myco server; check the URL` };
  if (res.status === 401) {
    let body: unknown;
    try { body = await res.json(); } catch (error) {
      if (!(error instanceof SyntaxError)) return { kind: 'unavailable', reason: `${origin} could not report its sign-in settings: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (body !== null && typeof body === 'object' && Reflect.get(body, 'error') === 'sign_in_unconfigured') {
      return { kind: 'absent', reason: `${origin}: GitHub sign-in is not configured` };
    }
    return res.headers.has(PROTOCOL_HEADER)
      ? { kind: 'unavailable', reason: `${origin}: this server is older and can't report its sign-in state; run myco server update first` }
      : wrongAddress;
  }
  await res.body?.cancel();
  if (res.status === 404 || (res.status !== 302 && !res.headers.has(PROTOCOL_HEADER))) return wrongAddress;
  if (res.status !== 302) return { kind: 'unavailable', reason: `${origin}/auth/login answered ${res.status}` };
  let target: URL;
  try {
    target = new URL(res.headers.get('location') ?? '');
  } catch {
    return wrongAddress;
  }
  if (`${target.origin}${target.pathname}` !== GITHUB_AUTHORIZE) return wrongAddress;
  const presented = target.searchParams.get('client_id');
  if (!presented) return { kind: 'unavailable', reason: 'the server names no client id; run myco server update first' };
  if (clientId !== null && presented !== clientId) return { kind: 'unavailable', reason: 'the Deployment signs in with a different client id' };
  const redirectUri = target.searchParams.get('redirect_uri');
  if (redirectUri !== `${origin}/auth/callback`) return { kind: 'unavailable', reason: `the Deployment's callback is ${redirectUri ?? 'absent'}, not ${origin}/auth/callback` };
  return { kind: 'configured', clientId: presented };
}

async function probeSignIn(origin: string, clientId: string | null, fetchImpl: typeof fetch): Promise<VerifyResult> {
  const state = await signInState(origin, fetchImpl, clientId);
  return state.kind === 'configured' ? { ok: true } : { ok: false, reason: state.reason };
}

export interface PendingSignIn extends RegisteredApp { url: string; at: number; installed: boolean }

/** Private conversion credentials, scoped to the target and callback origin. */
export function signInPendingPath(target: SignInTarget): string {
  return path.join(target.kind === 'cloudflare' ? path.dirname(deploymentRecordPath(target.mycoHome)) : target.paths.root, 'sign-in-pending.json');
}

function readSignInPending(target: SignInTarget, url?: string): PendingSignIn | null {
  const file = signInPendingPath(target);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !isPrivateMode(stat.mode)) throw new Error('pending registration must be a private regular file');
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value === null || typeof value !== 'object') throw new Error('invalid pending registration');
    const pending = value as PendingSignIn;
    if (!['clientId', 'clientSecret', 'slug', 'htmlUrl', 'name', 'url'].every((key) => typeof Reflect.get(pending, key) === 'string')
      || !Number.isFinite(pending.at) || !(pending.ownerLogin === null || typeof pending.ownerLogin === 'string')
      || !(pending.owner === undefined || pending.owner === null || ownerOf(pending.owner) !== null)
      || !(pending.installed === undefined || typeof pending.installed === 'boolean')) throw new Error('invalid pending registration');
    validateCredentials(pending);
    if (pending.privateKey !== undefined && (typeof pending.privateKey !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(pending.privateKey))) throw new Error('invalid pending App key');
    if (pending.privateKeyPem !== undefined && typeof pending.privateKeyPem !== 'string') throw new Error('invalid pending App PEM');
    if (url !== undefined) assertPendingUrl(target, pending, url);
    return { ...pending, installed: pending.installed === true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw explainPendingFailure(target, error, `Cannot read pending sign-in registration at ${file}; restore its private file and run myco server github-app again`);
  }
}

/** Validate a pending conversion without exposing its credentials to the conductor. */
export function hasPendingSignIn(target: SignInTarget, url: string): boolean {
  return readSignInPending(target, url) !== null;
}

function assertPendingUrl(target: SignInTarget, pending: PendingSignIn, url: string): void {
  if (pending.url !== new URL(url).origin) throw pendingRefusal(target, `Pending sign-in registration at ${signInPendingPath(target)} belongs to ${pending.url}; use that URL to finish it`);
}

function validateCredentials(app: Pick<RegisteredApp, 'clientId' | 'clientSecret'>): void {
  if (![app.clientId, app.clientSecret].every((value) => typeof value === 'string' && value.length > 0 && value.trim() === value && !/[\r\n\0]/.test(value))) {
    throw new RegistrationRefused('GitHub client id and secret must be non-empty single-line values; check --client-id and pipe the regenerated secret to --client-secret-stdin');
  }
}

function persistSignInPending(target: SignInTarget, app: RegisteredApp, url: string, at: number, installed = false): PendingSignIn {
  validateCredentials(app);
  const pending = { ...app, url: new URL(url).origin, at, installed };
  const file = signInPendingPath(target);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(file, `${JSON.stringify(pending)}\n`, { mode: 0o600, durable: true });
  return pending;
}

class PendingRegistrationRefused extends RegistrationRefused {}

function pendingRefusal(target: SignInTarget, reason: string): PendingRegistrationRefused {
  return new PendingRegistrationRefused(`${reason}. Run myco server github-app --discard-pending --target ${target.kind} to discard ${signInPendingPath(target)}, then delete or reuse the app on GitHub.`);
}

function explainPendingFailure(target: SignInTarget, error: unknown, reason?: string): PendingRegistrationRefused {
  return error instanceof PendingRegistrationRefused ? error : pendingRefusal(target, reason ?? (error instanceof Error ? error.message : String(error)));
}

function clearSignInPending(target: SignInTarget): void {
  const file = signInPendingPath(target);
  fs.unlinkSync(file);
  syncDirectoryForDurability(path.dirname(file));
}

function cleanPendingTemps(target: SignInTarget): void {
  const file = signInPendingPath(target);
  let entries: string[];
  try { entries = fs.readdirSync(path.dirname(file)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const base = path.basename(file);
  let removed = false;
  for (const entry of entries) {
    if (entry.startsWith(`${base}.`) && (entry.endsWith('.tmp') || entry.startsWith(`${base}.tmp-`) || entry.startsWith(`${base}.key.tmp-`))) {
      fs.unlinkSync(path.join(path.dirname(file), entry));
      removed = true;
    }
  }
  if (removed) syncDirectoryForDurability(path.dirname(file));
}

async function withRegistrationLock<T>(target: SignInTarget, operation: () => Promise<T>): Promise<T> {
  const run = async () => {
    try { cleanPendingTemps(target); } catch {
      throw pendingRefusal(target, 'Cannot remove unfinished sign-in files; restore access to the server directory');
    }
    try { return await operation(); } catch (error) {
      if (fs.existsSync(signInPendingPath(target))) throw explainPendingFailure(target, error);
      throw error;
    }
  };
  if (target.kind === 'cloudflare') return withCloudflareOperation(target.mycoHome, run);
  const root = target.paths.root;
  fs.mkdirSync(path.dirname(root), { recursive: true, mode: 0o700 });
  const held = LifecycleLock.acquire(`${root}.sign-in.lock`, { command: 'myco server github-app' });
  if (!held.acquired) throw new RegistrationRefused('sign-in registration is already in progress; wait for it to finish and run myco server github-app again');
  try { return await run(); } finally { held.lock.release(); }
}

/** Discard only the saved registration, after naming the app the operator can delete or reuse. */
export async function discardSignInPending(target: SignInTarget, log: (line: string) => void): Promise<void> {
  return withRegistrationLock(target, async () => {
    const file = signInPendingPath(target);
    const keyJournal = `${file}.key`;
    if (fs.existsSync(keyJournal)) {
      fs.unlinkSync(keyJournal);
      syncDirectoryForDurability(path.dirname(file));
      log('Discarded the pending App key import. Sign-in credentials were preserved. Generate a new key in GitHub and run the import again.');
    }
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      log(`No pending sign-in registration at ${file}.`);
      return;
    }
    let htmlUrl: unknown;
    if (stat.isFile()) {
      try { htmlUrl = JSON.parse(fs.readFileSync(file, 'utf8')).htmlUrl; } catch {
        log('The saved app URL could not be read.');
      }
    }
    const appUrl = typeof htmlUrl === 'string' && /^https:\/\/github\.com\/(?:apps\/[\w-]+|settings\/apps(?:\/[\w-]+)?)$/.test(htmlUrl)
      ? htmlUrl : 'https://github.com/settings/apps';
    log(`Delete or reuse the app at ${appUrl}. To reuse it, regenerate its secret and run myco server github-app --existing --target ${target.kind} --url <server-url> --client-id <id> --client-secret-stdin.`);
    clearSignInPending(target);
    log(`Discarded pending sign-in registration at ${file}.`);
  });
}

/** Stage converted credentials under the target's mutation lease, before installation. */
export async function writeSignInPending(target: SignInTarget, app: RegisteredApp, url: string, at = Date.now()): Promise<PendingSignIn> {
  return withRegistrationLock(target, async () => {
    if (readSignInPending(target, url) !== null) throw pendingRefusal(target, `Pending sign-in registration already exists at ${signInPendingPath(target)}; run myco server github-app again to resume it`);
    const write = () => persistSignInPending(target, app, url, at);
    return target.kind === 'local' ? new LocalVolume(target.paths).exclusive(write) : write();
  });
}

/** Multiple recorded Deployments require an explicit target. */
export function resolveSignInTarget(named: string | undefined, mycoHome?: string): SignInTarget {
  const record = readDeploymentRecord(mycoHome);
  const bundle = retiredComposeBundle(mycoHome);
  if (named === 'compose' || (named === undefined && bundle !== null)) throw new RegistrationRefused(composeRetiredMessage(bundle));
  const localPaths = resolveLocalPaths(mycoHome);
  const local = localDeploymentPresent(localPaths);
  if (named === 'local') {
    if (!local) throw new RegistrationRefused('no native Deployment on this machine; `myco server create --target local` provisions one');
    return { kind: 'local', paths: localPaths };
  }
  if (named === 'cloudflare') {
    if (record === null) throw new RegistrationRefused(missingDeploymentRecordMessage(mycoHome));
    return { kind: 'cloudflare', record, mycoHome };
  }
  if (named !== undefined) throw new RegistrationRefused(`--target must be local or cloudflare, and is ${JSON.stringify(named)}`);
  if (record !== null && local) throw new RegistrationRefused('this machine holds multiple Deployments; pass --target local or --target cloudflare');
  if (local) return { kind: 'local', paths: localPaths };
  if (record !== null) return { kind: 'cloudflare', record, mycoHome };
  throw new RegistrationRefused('no Deployment on this machine: no native record or Cloudflare record');
}

/** The whole flow, start to verified. */
export async function registerGitHubApp(options: RegisterOptions): Promise<RegistrationResult> {
  if (!isDeploymentUrl(options.url)) throw new RegistrationRefused(`${options.url} is not an https Deployment URL`);
  if (options.existing !== undefined) validateCredentials(options.existing);
  const proposedName = options.name ?? await defaultAppName(options.url);
  if (proposedName.trim() === '' || proposedName.length > APP_NAME_MAX) throw new RegistrationRefused(`GitHub requires an app name of 1 to ${APP_NAME_MAX} characters; pass --name <shorter>`);
  return withRegistrationLock(options.target, async () => {
    if (options.target.kind === 'cloudflare') options = { ...options, runner: operationWranglerRunner(options.runner) };
    let pending = readSignInPending(options.target);
    if (pending?.installed && options.target.kind === 'local') {
      const target = options.target;
      const completed = pending;
      await new LocalVolume(target.paths).reading(async () => {
        const secrets = readLocalSecrets(target.paths);
        const keySettled = completed.privateKeyPem === undefined && (completed.privateKey === undefined || secrets.GITHUB_APP_PRIVATE_KEY === completed.privateKey);
        if (secrets.GITHUB_CLIENT_ID === completed.clientId && secrets.GITHUB_CLIENT_SECRET === completed.clientSecret && keySettled) {
          clearSignInPending(target);
          pending = null;
        }
      });
    }
    if (pending !== null) assertPendingUrl(options.target, pending, options.url);
    if (pending !== null) assertRegistrationOwner(options, pending, true);
    if (pending !== null && options.existing !== undefined && pending.clientId !== options.existing.clientId) {
      throw pendingRefusal(options.target, `Pending sign-in registration at ${signInPendingPath(options.target)} has a different client id; resume it before installing another app`);
    }
    if (pending !== null || options.target.kind !== 'local') {
      const state = await signInState(options.url, options.fetchImpl);
      if (pending === null && state.kind === 'configured' && options.existing === undefined) {
        return extendApp(options, state.clientId, async (key) => {
          await installHostedKey(options, key);
        });
      }
      if (pending !== null && state.kind === 'configured' && state.clientId !== pending.clientId && options.existing === undefined) {
        throw pendingRefusal(options.target, `Pending sign-in registration at ${signInPendingPath(options.target)} names client ${pending.clientId}, but the server uses client ${state.clientId}. Keep the live app by discarding the pending registration, then import its private key with myco server github-app --target ${options.target.kind} --url ${new URL(options.url).origin} --private-key-file <downloaded.pem>`);
      }
      if (options.target.kind === 'cloudflare' && pending?.installed && state.kind === 'configured' && state.clientId === pending.clientId && options.existing === undefined) {
        recordSignInUrl(options);
        const repositoryAccess = await finishRepositoryAccess(options, pending, (app) => installHostedKey(options, app.privateKey));
        clearSignInPending(options.target);
        return { ...registrationResult(pending, options.url, { ok: true }), repositoryAccess, signInInstalled: true };
      }
      if (state.kind === 'unavailable' && options.target.kind !== 'local') {
        const reason = `Could not check GitHub sign-in: ${state.reason}. Check the server and run myco server github-app again`;
        throw pending === null ? new RegistrationRefused(reason) : pendingRefusal(options.target, reason);
      }
    }
    if (options.target.kind === 'local') {
      const result = await configureLocalSignIn(options.target.paths,
        async (install, current) => {
          if (pending !== null && current.GITHUB_CLIENT_ID && current.GITHUB_CLIENT_ID !== pending.clientId && options.existing === undefined) throw pendingRefusal(options.target, 'Pending registration differs from the native Deployment’s sign-in App; discard the pending registration and import the live App’s key');
          const { GITHUB_CLIENT_ID: clientId, GITHUB_CLIENT_SECRET: clientSecret } = current;
          if (pending === null && clientId && clientSecret && options.existing === undefined) {
            return extendApp(options, clientId, async (key) => {
              install({ clientId, clientSecret, privateKey: key });
            }, current.GITHUB_APP_PRIVATE_KEY ?? null);
          }
          return registerWithInstaller(options, async (app) => { install(app); }, pending, async (app) => { install(app); }, proposedName);
        }, options.url);
      const linked = existsSync(options.target.paths.databasePath) && await localOwnerLinked(options.target.paths, carriedNative());
      return { ...result, verified: { ok: false, pendingStart: true, reason: linked ? LOCAL_START_NEXT : LOCAL_OWNER_NEXT } };
    }
    return registerWithInstaller(options, (app) => installSignInSecrets(options.target, app, options.runner), pending, (app) => installHostedKey(options, app.privateKey), proposedName);
  });
}

const LOCAL_START_NEXT = 'start it: myco server install --target local.';

type SignInPair = Pick<RegisteredApp, 'clientId' | 'clientSecret'>;
type KeyInstaller = (app: SignInPair & { privateKey: string }) => Promise<void>;

async function installHostedKey(options: RegisterOptions, key: string): Promise<void> {
  const target = options.target;
  if (target.kind !== 'cloudflare') throw new Error('hosted target required');
  await putWorkerSecrets({ accountId: target.record.accountId, workerName: target.record.workerName, mycoHome: target.mycoHome, runner: options.runner }, { GITHUB_APP_PRIVATE_KEY: key });
}

async function registerWithInstaller(options: RegisterOptions, install: (app: SignInPair) => Promise<void>, pending: PendingSignIn | null, installKey: KeyInstaller, name: string): Promise<RegistrationResult> {
  if (pending === null && options.existing === undefined && (options.privateKeyPem !== undefined || options.readPrivateKey !== undefined)) throw new RegistrationRefused(`App key was not installed: this Deployment has no configured sign-in App. Recover sign-in first: myco server github-app --existing --target ${options.target.kind} --url ${new URL(options.url).origin} --client-id <id> --client-secret-stdin`);
  const log = options.log ?? (() => undefined);
  const fetchImpl = options.fetchImpl ?? fetch;
  const state = randomBytes(32).toString('base64url');
  const formPath = `/${randomBytes(16).toString('base64url')}`;

  const app = options.existing !== undefined ? {
    ...options.existing, slug: pending?.slug ?? '', htmlUrl: pending?.htmlUrl ?? 'https://github.com/settings/apps',
    name: pending?.name ?? options.name ?? 'Existing GitHub App', ownerLogin: pending?.ownerLogin ?? null,
    privateKey: pending?.privateKey, privateKeyPem: pending?.privateKeyPem,
  } : pending ?? await new Promise<RegisteredApp>((resolve, reject) => {
    let formServed = false;
    let openingReported = false;
    const reportOpening = (line: string) => {
      if (openingReported) return;
      openingReported = true;
      log(line);
    };
    const reportOpened = () => reportOpening(`Opened the GitHub App registration page in your browser. The link is single-use. Run the command again for a new one. ${MANIFEST_LOST}`);
    let callbackTaken = false;
    let manifest: GitHubAppManifest | null = null;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', `http://${LOOPBACK}`);
      if (url.pathname === formPath && req.method === 'GET' && formServed) {
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
        res.end(OPENED_ONCE_PAGE);
        return;
      }
      if (url.pathname === formPath && req.method === 'GET' && !formServed && manifest !== null) {
        formServed = true;
        reportOpened();
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(manifestPage(manifest, manifestFormAction(options.org, state)));
        return;
      }
      if (url.pathname === '/callback' && req.method === 'GET' && !callbackTaken) {
        const code = url.searchParams.get('code');
        if (url.searchParams.get('state') !== state || code === null || code === '') {
          // Not the registration this command started; the listener keeps waiting for it.
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('This registration was not started by the command that is listening here.');
          return;
        }
        callbackTaken = true;
        clearTimeout(timer);
        convertManifestCode(code, fetchImpl).then((converted) => {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(ownedAsAsked(options, converted) ? installPage(converted) : RETURN_PAGE);
          finish(null, converted);
        }).catch((err: unknown) => {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(RETURN_PAGE);
          finish(err instanceof Error ? err : new Error(String(err)));
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      res.end(NOT_FOUND_PAGE);
    });
    const timer = setTimeout(() => finish(new RegistrationRefused(`no registration arrived within ${Math.round((options.timeoutMs ?? REGISTRATION_TIMEOUT_MS) / 60_000)} minutes. ${MANIFEST_LOST}`)), options.timeoutMs ?? REGISTRATION_TIMEOUT_MS);
    let settled = false;
    function finish(err: Error | null, value?: RegisteredApp): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      if (err !== null) reject(err);
      else resolve(value!);
    }
    server.on('error', (err) => finish(err));
    server.listen(options.port ?? 0, LOOPBACK, () => {
      const address = server.address();
      if (address === null || typeof address === 'string') return finish(new Error('the loopback listener did not report a port'));
      const local = `http://${LOOPBACK}:${address.port}`;
      manifest = manifestFor({ url: options.url, name, redirectUrl: `${local}/callback` });
      const page = `${local}${formPath}`;
      const manual = () => reportOpening(`Open this page in your browser to register the app:\n  ${page}\nThis command serves the page on this machine. From another computer, forward the port first (ssh -L ${address.port}:${LOOPBACK}:${address.port} <this machine>), then open the same link there.\nThe link is single-use. ${MANIFEST_LOST}`);
      Promise.resolve().then(() => options.openUrl ? options.openUrl(page) : false)
        .then(opened => { if (opened === false) manual(); else reportOpened(); }, manual);
    });
  });

  if (pending === null) assertRegistrationOwner(options, app, false);
  if (pending === null || options.existing !== undefined) persistSignInPending(options.target, app, options.url, Date.now());
  if (pending === null && options.existing === undefined && app.name !== name) {
    log(`GitHub registered the app as ${JSON.stringify(app.name)} (the name was edited on GitHub's page).`);
  }
  const owner = options.existing === undefined && app.ownerLogin !== null ? `, owned by ${app.ownerLogin}` : '';
  log(`Installing ${app.name}${owner} (${app.htmlUrl}) on the server…`);
  await install({ clientId: app.clientId, clientSecret: app.clientSecret });
  persistSignInPending(options.target, app, options.url, pending?.at ?? Date.now(), true);
  recordSignInUrl(options);
  const verified: VerifyResult = options.target.kind === 'local'
    ? { ok: false, pendingStart: true, reason: LOCAL_START_NEXT }
    : await verifySignIn(options.url, app.clientId, { fetchImpl });
  const repositoryAccess = await finishRepositoryAccess(options, app, installKey);
  if (verified.ok || options.target.kind === 'local') clearSignInPending(options.target);
  return { ...registrationResult(app, options.url, verified), repositoryAccess, signInInstalled: true };
}

function registrationResult(app: RegisteredApp, url: string, verified: VerifyResult): RegistrationResult {
  return { app: { slug: app.slug, htmlUrl: app.htmlUrl, name: app.name, clientId: app.clientId, ownerLogin: app.ownerLogin }, callbackUrl: `${new URL(url).origin}/auth/callback`, verified };
}

function recordSignInUrl(options: RegisterOptions): void {
  if (options.target.kind === 'cloudflare') {
    updateDeploymentRecord({ url: new URL(options.url).origin }, options.target.mycoHome);
  }
}

/** Whether GitHub registered the App under the organization the operator named, or under their own account when they named none. */
const ownedAsAsked = (options: Pick<RegisterOptions, 'org'>, app: Pick<RegisteredApp, 'ownerLogin'>): boolean =>
  options.org === undefined || app.ownerLogin?.toLowerCase() === options.org.toLowerCase();

function assertRegistrationOwner(options: RegisterOptions, app: RegisteredApp, pending: boolean): void {
  if (ownedAsAsked(options, app)) return;
  const reason = `GitHub answered with an app owned by ${app.ownerLogin ?? 'an unknown account'}, not ${options.org}`;
  if (pending) throw pendingRefusal(options.target, reason);
  throw new RegistrationRefused(`${reason}. Delete the unwanted app at ${app.htmlUrl}, then run myco server github-app --target ${options.target.kind} --url ${options.url} --org ${options.org} again.`);
}

async function readPrivateKey(options: RegisterOptions): Promise<string | undefined> {
  return options.readPrivateKey === undefined ? options.privateKeyPem : options.readPrivateKey();
}

async function finishRepositoryAccess(options: RegisterOptions, app: RegisteredApp, install: KeyInstaller): Promise<'instructions' | 'installed'> {
  const log = options.log ?? (() => undefined);
  const origin = new URL(options.url).origin;
  try {
    const pem = await readPrivateKey(options);
    const identity = await importAppKey({ file: `${signInPendingPath(options.target)}.key`, target: options.target.kind,
      clientId: app.clientId, url: origin, pem,
      converted: pem === undefined && (app.privateKey !== undefined || app.privateKeyPem !== undefined) ? app : undefined,
      fetchImpl: options.fetchImpl ?? fetch, install: (privateKey) => install({ clientId: app.clientId, clientSecret: app.clientSecret, privateKey }) });
    if (identity !== null) {
      log('GitHub App key installed.');
      recordApp(options, identity);
      installStep(log, { slug: identity.slug, owner: identity.owner }, await serverAnswers(options));
      return 'installed';
    }
    log('Sign-in credentials installed. Repository access still needs the App’s private key: GitHub’s registration answer carried none.');
  } catch (error) {
    log(`Sign-in credentials installed. Repository access still needs the App’s private key. ${error instanceof Error ? error.message : 'App key setup failed.'}`);
  }
  log(`To resume a pending key import, run myco server github-app --target ${options.target.kind} --url ${origin} again.`);
  keyImportStep(log, { target: options.target.kind, origin });
  return 'instructions';
}

async function extendApp(options: RegisterOptions, clientId: string, install: (key: string) => Promise<void>, heldKey?: string | null): Promise<RegistrationResult> {
  const origin = new URL(options.url).origin;
  if (options.org !== undefined || options.name !== undefined) throw new RegistrationRefused(`The configured App was not changed: --org and --app-name apply to a new registration. Omit them to extend repository access: myco server github-app --target ${options.target.kind} --url ${origin}.`);
  const log = options.log ?? (() => undefined);
  const identity = await importAppKey({ file: `${signInPendingPath(options.target)}.key`, target: options.target.kind, clientId, url: origin,
    pem: await readPrivateKey(options), fetchImpl: options.fetchImpl ?? fetch, install });
  let observed: 'installed' | 'instructions' = 'instructions';
  if (identity !== null) {
    log('GitHub App key installed. Sign-in credentials were preserved.');
    recordApp(options, identity);
    installStep(log, { slug: identity.slug, owner: identity.owner }, await serverAnswers(options));
  } else {
    log(`This server already signs in with App client ${clientId}; sign-in was not changed.`);
    observed = await observeRepositoryAccess(options, heldKey === undefined ? undefined : { clientId, key: heldKey });
  }
  return {
    app: { clientId, slug: identity?.slug ?? '', name: identity?.name ?? 'Existing GitHub App', ownerLogin: identity?.owner?.login ?? null,
      htmlUrl: identity === null ? 'https://github.com/settings/apps' : `https://github.com/apps/${identity.slug}` },
    callbackUrl: `${origin}/auth/callback`, verified: { ok: false, notChecked: true, reason: 'Sign-in credentials were unchanged; no sign-in installation was performed.' }, repositoryAccess: identity === null ? observed : 'installed',
  };
}

/** Keeps the App GitHub named for a hosted Deployment, so its install page can be offered again without the key. */
function recordApp(options: RegisterOptions, identity: GitHubAppIdentity): void {
  if (options.target.kind === 'cloudflare') updateDeploymentRecord({ githubApp: { slug: identity.slug, owner: identity.owner } }, options.target.mycoHome);
}

/** Whether the Deployment answers now, so GitHub's return after an installation reaches it; a hosted one always serves. */
async function serverAnswers(options: Pick<RegisterOptions, 'target' | 'url' | 'fetchImpl'>): Promise<boolean> {
  if (options.target.kind !== 'local') return true;
  return (await signInState(options.url, options.fetchImpl ?? fetch)).kind !== 'unavailable';
}

/** Up to this many of the App's installations are read to find its owner's. */
const INSTALLATIONS_READ = 100;

/**
 * Whether the App's owner has an installation that is not suspended, as GitHub answers the App now; null when GitHub
 * could not say. https://docs.github.com/en/rest/apps/apps#list-installations-for-the-authenticated-app
 */
async function ownerInstalled(clientId: string, privateKey: string, owner: GitHubAppOwner, fetchImpl: typeof fetch): Promise<boolean | null> {
  try {
    const response = await githubAppAccess({ clientId, privateKey, fetchImpl }).app(`/app/installations?per_page=${INSTALLATIONS_READ}`, { next: 'Run the command again.' });
    if (response.status !== 200) { await response.body?.cancel(); return null; }
    const rows: unknown = await response.json();
    if (!Array.isArray(rows)) return null;
    return rows.some((row: unknown) => ownerOf((row as { account?: unknown } | null)?.account)?.id === owner.id && (row as { suspended_at?: unknown }).suspended_at == null);
  } catch { return null; }
}

/**
 * What repository access still needs once sign-in works, observed apart from sign-in, and the one next step printed:
 * a key import waiting to finish; no key on the server yet; or a key and no installation on the App's owner, with the
 * owner's install link again. Nothing is written.
 */
export async function observeRepositoryAccess(options: Pick<RegisterOptions, 'target' | 'url' | 'fetchImpl' | 'log' | 'runner'>,
  held?: { clientId: string; key: string | null }): Promise<'installed' | 'instructions'> {
  const log = options.log ?? (() => undefined);
  const origin = new URL(options.url).origin;
  const target = options.target;
  const settings = `${origin}${GITHUB_APP_SETUP_PATH}`;
  if (existsSync(`${signInPendingPath(target)}.key`)) {
    log(`A verified App key is waiting to be installed on this server. Finish it: myco server github-app --target ${target.kind} --url ${origin}`);
    return 'instructions';
  }
  let key: string | null;
  let id = held?.clientId;
  if (target.kind === 'local') {
    const secrets = held ?? await new LocalVolume(target.paths).reading(async () => {
      const read = readLocalSecrets(target.paths);
      return { clientId: read.GITHUB_CLIENT_ID, key: read.GITHUB_APP_PRIVATE_KEY ?? null };
    });
    key = secrets.key;
    id = secrets.clientId;
  } else {
    const configDir = ensureCommandDir(target.mycoHome);
    const names = await workerSecretNames({ accountId: target.record.accountId, workerName: target.record.workerName, runner: options.runner, configDir, mycoHome: target.mycoHome });
    key = names.includes('GITHUB_APP_PRIVATE_KEY') ? '' : null;
  }
  if (key === null || (target.kind === 'local' && id === undefined)) {
    log('Sign-in works, but this server does not hold the GitHub App’s private key yet, so Myco cannot read repositories.');
    keyImportStep(log, { target: target.kind, origin });
    return 'instructions';
  }
  if (target.kind === 'cloudflare') {
    const app = readDeploymentRecord(target.mycoHome)?.githubApp;
    if (app === undefined) {
      log(`This server holds the App’s key. Settings → Repositories shows whether the App is installed, and links its install page: ${settings}`);
      return 'instructions';
    }
    log(`This server holds the App’s key. Settings → Repositories shows whether the App is installed: ${settings}`);
    installStep(log, app);
    return 'instructions';
  }
  if (id === undefined) return 'instructions';
  let identity: GitHubAppIdentity;
  try { identity = await proveAppKey(id, key, options.fetchImpl ?? fetch, keyImportCommand(target.kind, origin)); }
  catch (error) {
    log(error instanceof Error ? error.message : 'GitHub did not accept this server’s App key.');
    keyImportStep(log, { target: target.kind, origin });
    return 'instructions';
  }
  if (identity.owner !== null && await ownerInstalled(id, key, identity.owner, options.fetchImpl ?? fetch) === true) {
    log(`The App is installed on ${ownerWords(identity.owner)}. Settings → Repositories shows what it reads: ${settings}`);
    return 'installed';
  }
  installStep(log, identity, await serverAnswers(options));
  return 'instructions';
}

interface PendingKey { clientId: string; privateKey: string; url: string }

/** Owns the private import journal under the registration's target lock. */
async function importAppKey(options: {
  file: string; target: SignInTarget['kind']; clientId: string; url: string; pem?: string; fetchImpl: typeof fetch;
  converted?: Pick<RegisteredApp, 'privateKey' | 'privateKeyPem'>;
  install: (key: string) => Promise<void>;
}): Promise<GitHubAppIdentity | null> {
  const next = keyImportCommand(options.target, options.url);
  let pending: PendingKey | null = null;
  try {
    const stat = fs.lstatSync(options.file);
    if (!stat.isFile() || !isPrivateMode(stat.mode)) throw new Error('key import journal must be a private regular file');
    const value: unknown = JSON.parse(fs.readFileSync(options.file, 'utf8'));
    if (value === null || typeof value !== 'object') throw new Error('invalid key import journal');
    const record = value as PendingKey;
    if (record.clientId !== options.clientId || record.url !== options.url || typeof record.privateKey !== 'string') throw new Error('key import journal belongs to another App or origin');
    pending = record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`App key was not installed: cannot resume the private import journal. Restore its permissions and origin, then run ${next}`, { cause: error });
  }
  if (pending !== null && options.pem !== undefined && normalizeAppKey(options.pem, next) !== pending.privateKey) {
    throw new Error(`App key was not installed: a different key import is pending. Resume it without a key input first: myco server github-app --target ${options.target} --url ${options.url}`);
  }
  const pem = options.pem ?? options.converted?.privateKeyPem;
  const key = pending?.privateKey ?? (pem === undefined ? options.converted?.privateKey : normalizeAppKey(pem, next));
  if (key === undefined) return null;
  const persist = () => {
    fs.mkdirSync(path.dirname(options.file), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(options.file, `${JSON.stringify({ clientId: options.clientId, url: options.url, privateKey: key })}\n`, { mode: 0o600, durable: true });
  };
  if (pending === null && options.converted !== undefined) persist();
  const app = await proveAppKey(options.clientId, key, options.fetchImpl, next);
  if (pending === null && options.converted === undefined) persist();
  try { await options.install(key); } catch (error) {
    throw new Error(`App key installation was not acknowledged; it may already be installed. The private pending import is preserved at ${options.file}. Reason: ${error instanceof Error ? error.message : 'the secret writer returned no acknowledgment'}. Next: myco server github-app --target ${options.target} --url ${options.url} (omit the key input to replay the same verified key).`, { cause: error });
  }
  fs.unlinkSync(options.file);
  syncDirectoryForDurability(path.dirname(options.file));
  return app;
}
