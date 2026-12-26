/**
 * Setting up a Deployment's GitHub App for repository access: the App's expected name, its pages on GitHub, the
 * operator's exact commands, and the checklist the dashboard shows. The dashboard, the page GitHub returns to after an
 * installation, and `myco server github-app` read the same words and links from here.
 */
import type { GitHubAppOwner, GitHubAppStatus } from './github-app.js';

/** GitHub's limit on an App's name. */
export const APP_NAME_MAX = 34;
const GITHUB = 'https://github.com';
/** The dashboard section that carries the whole setup. */
export const GITHUB_APP_SETUP_PATH = '/settings/repositories#github-app';
/** The App's setup address on the Deployment: where GitHub returns a person after they install the App or change its repositories. */
export const GITHUB_APP_INSTALLED_PATH = '/auth/github-app/installed';
/** The query parameter that carries the installation GitHub returned with into the dashboard's Repositories settings. */
export const RETURNED_INSTALLATION_PARAM = 'installation';

/** The operator command's names for a Deployment's targets. */
export type OperatorTarget = 'local' | 'cloudflare';

const isLoopbackHost = (host: string): boolean =>
  host === '[::1]' || host === '::1' || host === 'localhost' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);

async function shortHash(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...digest.slice(0, 2)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function wholeWords(label: string, available: number): string {
  if (label.length <= available) return label;
  const boundary = label.slice(0, available + 1).match(/^(.+)[. _-]/u);
  return boundary?.[1]?.replace(/[. _-]+$/u, '') || label.slice(0, available);
}

/**
 * The name registration gives a new App, derived from the Deployment's address: it fits GitHub's limit, and a loopback
 * address is told apart by the operator's machine name and port. Null for a loopback address when that machine's name
 * is not known.
 */
export async function defaultAppName(url: string, machineHostname: string | null): Promise<string | null> {
  const address = new URL(url);
  const loopback = isLoopbackHost(address.hostname);
  const port = address.port || (address.protocol === 'https:' ? '443' : '80');
  if (loopback && machineHostname === null) return null;
  const host = loopback ? `${machineHostname}:${port}` : address.host;
  const full = `Myco (${host})`;
  if (!loopback && full.length <= APP_NAME_MAX) return full;
  const hash = await shortHash(host);
  if (loopback) {
    const available = APP_NAME_MAX - `Myco (-${hash}:${port})`.length;
    return `Myco (${wholeWords(machineHostname!, available)}-${hash}:${port})`;
  }
  const label = host.split('.')[0]!;
  const available = APP_NAME_MAX - 'Myco ()'.length - '-'.length - hash.length;
  return `Myco (${wholeWords(label, available)}-${hash})`;
}

/**
 * The App's own pages on GitHub. `install` installs it on its owner directly when the owner's id is known; `installAnywhere`
 * lets the person choose the account. Its settings live under its owner, so they are known only once the owner is.
 */
export function githubAppPages(slug: string, owner: GitHubAppOwner | null) {
  const settings = owner === null ? null
    : owner.type === 'Organization' ? `${GITHUB}/organizations/${encodeURIComponent(owner.login)}/settings/apps/${slug}` : `${GITHUB}/settings/apps/${slug}`;
  const installAnywhere = `${GITHUB}/apps/${slug}/installations/new`;
  return { app: `${GITHUB}/apps/${slug}`, install: owner === null ? installAnywhere : installOnAccount(slug, owner.id), installAnywhere, settings };
}

/** GitHub's install page for the App on one account, named by its numeric id, past the account picker. */
export const installOnAccount = (slug: string, accountId: number): string => `${GITHUB}/apps/${slug}/installations/new/permissions?target_id=${accountId}`;

/** Where an account changes which repositories its installation of the App includes. */
export const installationPage = (installationId: number, account: Pick<GitHubAppOwner, 'login' | 'type'>): string => account.type === 'Organization'
  ? `${GITHUB}/organizations/${encodeURIComponent(account.login)}/settings/installations/${installationId}`
  : `${GITHUB}/settings/installations/${installationId}`;

export const ownerWords = (owner: Pick<GitHubAppOwner, 'login' | 'type'>): string => `${owner.login} (${owner.type === 'Organization' ? 'an organization' : 'a personal account'})`;

/** Where the App's own settings live on GitHub, and what a person goes there for. */
export const appSettingsLocation = (owner: Pick<GitHubAppOwner, 'login' | 'type'>): string =>
  `To change the App’s name, permissions or private key, open ${owner.type === 'Organization' ? `${owner.login}’s organization settings` : `${owner.login}’s personal settings`} in GitHub, then Developer settings → GitHub Apps.`;

/** The operator's command that imports a new private key for this Deployment's App, after a key rotation or a restore. */
export const keyImportCommand = (target: OperatorTarget, origin: string): string =>
  `myco server github-app --target ${target} --url ${origin} --private-key-file <downloaded.pem>`;

/** The import with what it needs around it: a native server is stopped while its secrets change, then started. */
export const keyImportCommands = (target: OperatorTarget, origin: string): string[] => target === 'local'
  ? ['myco server uninstall --target local', keyImportCommand(target, origin), 'myco server install --target local'] : [keyImportCommand(target, origin)];

/** What installing the App means, said on Myco's own pages before the person reaches GitHub's. */
export const INSTALL_WORDS = {
  reads: 'The App reads repositories read-only: their contents, pull requests and metadata. It cannot change anything, and it reads nothing else of the account.',
  choose: 'GitHub’s install page asks which repositories Myco may read: all of the account’s, or only the ones you select. Either works; Myco connects only the repositories your projects were joined from. Press Install, and GitHub returns you to Myco.',
  connects: 'A project an admin has joined connects by itself when its git remote matches a repository the App can read. An admin connects any other project by hand.',
} as const;

/** Guidance the checklist and the Project settings share. */
export const SETUP_WORDS = {
  install: 'Install the App on the account that owns your repositories. An organization is its own account and needs its own installation; an organization owner may need to approve it.',
  installElsewhere: 'Repositories of another account or organization are read only once the App is installed there too.',
  approve: 'The App is public, so anyone can install it. Installations by the account that owns the App are used; any other account’s only once approved here.',
  keyRotation: 'To install a new private key, generate one in the App’s settings on GitHub, then run this on the machine that created this server:',
  organizationInstall: (login: string): string => `Only an owner of the ${login} organization can install the App there; if you are not one, send them this link.`,
} as const;

/** The App as the Deployment knows it now: from GitHub's answer to its key. */
export interface KnownApp { slug: string; name: string; owner: GitHubAppOwner | null }
/** An installation as the checklist counts it. `owner` is true for the account that owns the App, which needs no approval. */
export interface SetupInstallation { installationId: number; account: GitHubAppOwner; approved: boolean; owner: boolean; suspended: boolean }

/** `GET /api/github-app`: every live fact the setup checklist is derived from. Nothing here is a stored “done” flag. */
export interface GitHubAppSetup {
  target: OperatorTarget;
  /** The address the operator declared for this Deployment, when it declared one. */
  origin: string | null;
  /** The sign-in Client ID; null when sign-in is not configured. */
  clientId: string | null;
  app: KnownApp | null;
  key: GitHubAppStatus;
  /** The App's installations; null until the key can list them. */
  installations: { list: SetupInstallation[]; more: boolean } | { error: string } | null;
  /** Live Projects, connected or not. */
  projects: number;
  connectedProjects: number;
  /**
   * A Project whose repository GitHub just let the App read; or, when none of the Projects probed could be read, why
   * for each and how many connected Projects were not probed. Null with no Project connected or no working key.
   */
  repository: { project: string; fullName: string } | { failed: Array<{ project: string; error: string }>; unchecked: number } | null;
}

/**
 * Why a Project with no repository is not connected by its remote, read live from GitHub: `readable` names the one
 * repository its remote names that an approved installation reads, which is connected when it can be.
 */
export type RemoteMatch =
  /**
   * Exactly one repository GitHub reads through a usable installation: `remote` is the remote that names it and
   * `fullName` its name on GitHub now, which differs after a rename. `automatic` is whether the member who bound that
   * remote is an administrator in good standing, so Myco connects it with no person.
   */
  | { state: 'readable'; remote: string; installationId: number; repositoryId: number; fullName: string; defaultBranch: string; automatic: boolean }
  | { state: 'no_github_remote'; remotes: string[] }
  | { state: 'unreadable'; remotes: string[] }
  | { state: 'ambiguous'; fullNames: string[] }
  | { state: 'too_many_remotes'; remotes: string[]; limit: number };

/** Who a connection made by a Project's own remote is recorded as made by. */
export const REMOTE_CONNECTION_ACTOR = 'myco:remote';

/** A Project connected by its remote, as an answer reports it. */
export interface RemoteConnection { projectId: string; project: string; fullName: string; remote: string }

const remoteList = (remotes: readonly string[]): string => remotes.join(', ');

/** The `owner/repo` a stored GitHub remote names, as the remote spells it. */
export const githubRemoteName = (remote: string): string => remote.replace(/^github\.com\//, '');

export const githubRemoteMatchesFullName = (remote: string, fullName: string): boolean =>
  githubRemoteName(remote).toLowerCase() === fullName.toLowerCase();

/** What a Project's Settings → Repository says about connecting by its remote. */
export function remoteMatchWords(match: RemoteMatch): string {
  switch (match.state) {
    case 'readable': {
      const named = githubRemoteMatchesFullName(match.remote, match.fullName) ? `Its remote names ${match.fullName}` : `Its remote names ${githubRemoteName(match.remote)}, which GitHub now calls ${match.fullName}`;
      return match.automatic ? `${named}, which the App can read.`
        : `${named}, which the App can read. The member who joined it from that remote is not an administrator, so Myco connects it only when an administrator does.`;
    }
    case 'no_github_remote': return match.remotes.length === 0
      ? 'No machine has joined this project from a git remote, so it does not connect by itself. Connect a repository by hand.'
      : `Its remote ${remoteList(match.remotes)} is not on GitHub, so it does not connect by itself. Connect a repository by hand.`;
    case 'unreadable': return `Its remote names ${remoteList(match.remotes)}, which no installation of the App this server uses can read. Install the App on the account that owns it, add the repository to that account’s installation, or approve that account in Settings → Repositories.`;
    case 'ambiguous': return `Its remotes name more than one repository the App can read (${remoteList(match.fullNames)}), so it does not connect by itself. Connect the one code tasks should read by hand.`;
    case 'too_many_remotes': return `It was joined from ${match.remotes.length} GitHub remotes, more than the ${match.limit} Myco checks at once, so it does not connect by itself. Connect a repository by hand.`;
  }
}

export type StepState = 'done' | 'todo' | 'failed' | 'waiting';
export type StepId = 'app' | 'installed' | 'connected';
export interface SetupLink { label: string; href: string }
export interface SetupStep { id: StepId; state: StepState; title: string; detail: string[]; links: SetupLink[]; commands: string[] }

const accounts = (list: SetupInstallation[]): string => list.map((installation) => ownerWords(installation.account)).join(', ');

/** The checklist, each step derived from the live facts in `setup`. `origin` is where the dashboard is open, used when the operator declared none. */
export function githubAppChecklist(setup: GitHubAppSetup, origin: string): SetupStep[] {
  const pages = setup.app === null ? null : githubAppPages(setup.app.slug, setup.app.owner);
  const installations = setup.installations !== null && 'list' in setup.installations ? setup.installations.list : null;
  const installed = installations?.filter((installation) => !installation.suspended) ?? [];
  const usable = installed.filter((installation) => installation.approved);
  const ownerName = setup.app?.owner === null || setup.app === null ? null : setup.app.owner.login;
  const address = setup.origin ?? origin;
  const installLinks: SetupLink[] = pages === null ? [] : [
    { label: ownerName === null ? 'Install the App in GitHub' : `Install the App on ${ownerName}`, href: pages.install },
    ...ownerName === null ? [] : [{ label: 'Install on another account', href: pages.installAnywhere }],
  ];

  const app: SetupStep = (() => {
    const step = (state: StepState, title: string, detail: string[] = [], commands: string[] = []): SetupStep => ({ id: 'app', state, title, detail, links: [], commands });
    if (setup.clientId === null) return step('todo', 'Register the GitHub App.', ['On the machine that created this server, run myco setup. It registers the App and sends you to GitHub to install it.']);
    switch (setup.key.state) {
      case 'ready': return step('done', `The App ${setup.key.app.name}${setup.key.app.owner === null ? '' : `, owned by ${ownerWords(setup.key.app.owner)},`} is registered and this server holds its key.`);
      case 'permissions_missing': return step('failed', `The App does not ask for the read-only repository access Myco needs: ${setup.key.missing.join('; ')}.`);
      case 'rate_limited': return step('waiting', setup.key.reason, ['The key was not checked. Press Check again then.']);
      case 'unavailable': return step('failed', `GitHub did not accept this server’s App key: ${setup.key.reason}`, [SETUP_WORDS.keyRotation], keyImportCommands(setup.target, setup.origin ?? origin));
      case 'key_absent': return step('todo', 'This server holds sign-in for the App but not its private key.', [SETUP_WORDS.keyRotation], keyImportCommands(setup.target, setup.origin ?? origin));
    }
  })();
  const installedStep: SetupStep = installations === null
    ? setup.installations !== null && 'error' in setup.installations
      ? { id: 'installed', state: 'failed', title: `GitHub did not list the App’s installations: ${setup.installations.error}`, detail: [], links: installLinks, commands: [] }
      : { id: 'installed', state: 'waiting', title: 'Install the App on the account that owns your repositories.', detail: ['Possible once this server holds the App’s key.'], links: [], commands: [] }
    : installed.length === 0
      ? { id: 'installed', state: 'todo', title: 'Install the App on the account that owns your repositories.', detail: [INSTALL_WORDS.reads, INSTALL_WORDS.choose], links: installLinks, commands: [] }
      : usable.length === 0
        ? { id: 'installed', state: 'todo', title: `Approve an account that installed the App: ${accounts(installed)}.`, detail: [SETUP_WORDS.approve], links: installLinks, commands: [] }
        : { id: 'installed', state: 'done', title: `Installed on ${accounts(usable)}.`, detail: [SETUP_WORDS.installElsewhere],
          links: pages === null ? [] : [{ label: 'Install on another account', href: pages.installAnywhere }], commands: [] };
  const repository = setup.repository;
  const connected: SetupStep = repository !== null && 'fullName' in repository
    ? { id: 'connected', state: 'done', title: `${repository.project} reads ${repository.fullName}.`, detail: [], links: [], commands: [] }
    : repository !== null
      ? unreadStep(repository)
      : usable.length === 0
        ? { id: 'connected', state: 'waiting', title: 'Connect a project to its repository.', detail: ['Possible once the App is installed.'], links: [], commands: [] }
        : setup.projects === 0
          ? { id: 'connected', state: 'waiting', title: 'Connect a project to its repository.', detail: [`Possible once a machine joins a repository: on that machine, run myco setup --join ${address}. ${INSTALL_WORDS.connects}`], links: [], commands: [] }
          : { id: 'connected', state: 'todo', title: 'No project is connected to its repository yet.', detail: [INSTALL_WORDS.connects, 'A project’s Settings → Repository says why it is not connected, and connects one by hand.'], links: [], commands: [] };
  return [app, installedStep, connected];
}

const CHECK_ANOTHER = 'To check another, open that project’s Settings → Repository and save its repository again; saving checks it with GitHub.';

/** The connected step when no probed Project's repository could be read: a sample, unless every connection was probed. */
function unreadStep(repository: { failed: Array<{ project: string; error: string }>; unchecked: number }): SetupStep {
  const reasons = repository.failed.map(({ project, error }) => `${project}: ${error}`);
  const [only] = repository.failed;
  if (repository.unchecked > 0) {
    return { id: 'connected', state: 'failed', title: `Access could not be confirmed for the projects checked: ${repository.failed.map(({ project }) => project).join(', ')}.`,
      detail: [...reasons, `${repository.unchecked} other connected ${repository.unchecked === 1 ? 'project was' : 'projects were'} not checked. ${CHECK_ANOTHER}`], links: [], commands: [] };
  }
  return repository.failed.length === 1
    ? { id: 'connected', state: 'failed', title: `${only!.project}’s repository can’t be read: ${only!.error}`, detail: [], links: [], commands: [] }
    : { id: 'connected', state: 'failed', title: 'No connected project’s repository can be read.', detail: reasons, links: [], commands: [] };
}

/**
 * The section's one-line answer: set up only when a Project could read a repository. When the Projects probed could
 * not be read and others were not probed, it says access could not be confirmed for those named; otherwise what
 * remains and what is next.
 */
export function githubAppHeadline(steps: SetupStep[], setup: GitHubAppSetup): string {
  const remaining = steps.filter((step) => step.state !== 'done');
  const connected = steps.find((step) => step.id === 'connected')!;
  if (remaining.length === 0) return `Repository access is set up: ${connected.title}`;
  const repository = setup.repository;
  if (repository !== null && 'failed' in repository && repository.unchecked > 0) {
    return `Repository access could not be confirmed for the projects checked: ${repository.failed.map(({ project }) => project).join(', ')}. ${CHECK_ANOTHER}`;
  }
  return `Repository access is not set up yet: ${remaining.length} of ${steps.length} steps remain. Next: ${remaining[0]!.title}`;
}

/** What the page GitHub returns to after an installation shows: GitHub's own answer for that installation of this App, read with the App's key, naming no account. */
export type InstalledAnswer =
  | { state: 'installed'; app: KnownApp; suspended: boolean }
  | { state: 'unknown' }
  | { state: 'unavailable'; reason: string };
