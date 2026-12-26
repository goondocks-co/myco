import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  appSettingsLocation, githubAppChecklist, githubAppHeadline, githubAppPages, INSTALL_WORDS, ownerWords, RETURNED_INSTALLATION_PARAM,
  githubRemoteName, githubRemoteMatchesFullName, type GitHubAppSetup, type RemoteConnection, type SetupLink, type SetupStep, type StepState,
} from '@goondocks/myco-shared/github-app-setup';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { ActionLink, Button, CommandBlock, Disclosure, ErrorState, ExternalLink, LoadingState, StatusChip, tapTarget, type Tone } from '../../../design';
import {
  settingsRefusalText, useConnectByRemote, useGitHubAccountActions, useGitHubAppSetup, useGitHubInstallations,
} from '../../../hooks/use-settings';
import { SETTINGS_SECTIONS } from '../../../routes/nav';
import { ConnectionRow } from './ConnectionRow';
import { useProjectConnections } from './project-repositories';

const STATE: Record<StepState, { label: string; tone: Tone }> = {
  done: { label: 'Done', tone: 'ok' },
  todo: { label: 'To do', tone: 'warn' },
  failed: { label: 'Needs attention', tone: 'bad' },
  waiting: { label: 'Waiting', tone: 'neutral' },
};

/** Where a link to the GitHub App setup lands, on Repositories. */
export const GITHUB_ANCHOR = 'github-app';
const REPOSITORIES_PATH = SETTINGS_SECTIONS.find((section) => section.id === 'repositories')!.to;

/** Whether the App is set up and reading, as a chip. */
export function githubStatus(setup: GitHubAppSetup | undefined): { words: string; tone: Tone } {
  if (setup === undefined) return { words: 'Checking', tone: 'neutral' };
  const steps = githubAppChecklist(setup, window.location.origin);
  if (steps.every((step) => step.state === 'done')) return { words: 'Working', tone: 'ok' };
  return steps.some((step) => step.state === 'failed') ? { words: 'Needs attention', tone: 'bad' } : { words: 'Not set up', tone: 'warn' };
}

/** The App's setup, read live, and whether it works; Test reads both again. */
function useGitHubCheck() {
  const setup = useGitHubAppSetup();
  const data = setup.data;
  const keyWorks = data?.key.state === 'ready' || data?.key.state === 'permissions_missing';
  const installations = useGitHubInstallations(keyWorks);
  const check = () => { void setup.refetch(); if (keyWorks) void installations.refetch(); };
  const status = setup.isError ? { words: 'Could not check', tone: 'bad' as const } : githubStatus(data);
  return { setup, installations, keyWorks, check, status };
}

/** GitHub on Connections: what it is for and whether it works, Test, and the way to Repositories, where it is set up. */
export function GitHubRow() {
  const { setup, check, status } = useGitHubCheck();
  return (
    <ConnectionRow
      kind="github"
      label="GitHub"
      use="Sign-in, and reading your repositories."
      status={status}
      note={setup.dataUpdatedAt > 0 ? <p>{`Checked ${agoWords(setup.dataUpdatedAt, Date.now())}`}</p> : undefined}
      actions={<>
        <Button size="sm" onClick={check} pending={setup.isFetching}>Test</Button>
        <ActionLink to={`${REPOSITORIES_PATH}#${GITHUB_ANCHOR}`}>Repositories</ActionLink>
      </>}
    />
  );
}

/** The accounts the App is installed on, ignoring suspended ones. */
const installedOn = (setup: GitHubAppSetup): string[] => setup.installations !== null && 'list' in setup.installations
  ? setup.installations.list.filter((installation) => !installation.suspended).map((installation) => installation.account.login) : [];

const listWords = (items: readonly string[]): string => items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)!}`;

/**
 * GitHub on Repositories: which App reads your repositories, who owns it, where it is installed and whether it works,
 * with Test and installing it on another account. The live setup checklist folds under it, open until every step is
 * done.
 */
export function GitHubReadRow() {
  const { setup, installations, check, status } = useGitHubCheck();
  const data = setup.data;
  const app = data?.app ?? null;
  const pages = app === null ? null : githubAppPages(app.slug, app.owner);
  const installed = data === undefined ? [] : installedOn(data);
  const done = status.words === 'Working';
  const steps = data === undefined ? [] : githubAppChecklist(data, window.location.origin);
  return (
    <>
      <ConnectionRow
        id={GITHUB_ANCHOR}
        kind="github"
        label="GitHub"
        use={app === null
          ? 'Myco reads your repositories, read-only, through this server’s own GitHub App.'
          : `Myco reads your repositories, read-only, through its own GitHub App: ${app.name}${app.owner === null ? '' : `, owned by ${ownerWords(app.owner)}`}.`}
        status={status}
        note={<>
          {installed.length > 0 && <p data-installed-on="">{`Installed on ${listWords(installed)}${app?.owner == null ? '' : `. ${appSettingsLocation(app.owner)}`}`}</p>}
          {data !== undefined && !done && <p data-setup-headline="">{githubAppHeadline(steps, data)}</p>}
          {setup.dataUpdatedAt > 0 && <p>{`Checked ${agoWords(setup.dataUpdatedAt, Date.now())}`}</p>}
        </>}
        actions={<Button size="sm" onClick={check} pending={setup.isFetching}>Test</Button>}
      >
        {setup.isPending ? <LoadingState label="Checking the GitHub App with GitHub" count={2} />
          : setup.isError ? <ErrorState error={setup.error} onRetry={() => void setup.refetch()} />
          : done ? <Disclosure key="accounts" summary="Accounts it can read for">
            <div className="flex flex-col gap-s3"><Unapproved setup={setup.data} /><ApprovedAccounts installations={installations} /></div>
          </Disclosure>
          : <Disclosure key="setup" summary="Finish setting up" defaultOpen>
            <GitHubSetup setup={setup.data} installations={installations} />
          </Disclosure>}
      </ConnectionRow>
      {pages !== null && done && (
        <div className="flex flex-col gap-s3 px-s4 py-s4 sm:flex-row sm:items-center sm:justify-between sm:gap-s6">
          <p className="max-w-measure t-small text-muted">To read another account’s repositories, install the App there too. Signing in with GitHub does not install it.</p>
          <ExternalLink href={pages.installAnywhere} className={`shrink-0 t-small ${tapTarget}`}>Install on another account</ExternalLink>
        </div>
      )}
    </>
  );
}

/** The App's identity, its live checklist and the accounts approved here. */
export function GitHubSetup({ setup, installations }: { setup: GitHubAppSetup; installations: ReturnType<typeof useGitHubInstallations> }) {
  return (
    <div className="flex flex-col gap-s4" data-github-app-setup="">
      <AppIdentity setup={setup} />
      <Checklist setup={setup} />
      <ApprovedAccounts installations={installations} />
    </div>
  );
}

/** The accounts approved here, each withdrawn with one press, or why they could not be listed. */
function ApprovedAccounts({ installations }: { installations: ReturnType<typeof useGitHubInstallations> }) {
  const accounts = useGitHubAccountActions();
  return (
    <>
      {installations.isSuccess && installations.data.accounts.length > 0 && (
        <div className="flex flex-col gap-s2" data-approved-accounts="">
          <p className="t-small text-muted">Repositories can be connected from installations by these accounts:</p>
          {installations.data.accounts.map((account) => (
            <div key={account.accountId} className="flex flex-wrap items-center justify-between gap-s3">
              <span className="t-small">{ownerWords(account)}</span>
              <Button variant="ghost" pending={accounts.withdraw.isPending && accounts.withdraw.variables === account.accountId}
                onClick={() => accounts.withdraw.mutate(account.accountId)}>Remove approval</Button>
            </div>
          ))}
        </div>
      )}
      {installations.isError && <p role="alert" className="t-small text-bad">{settingsRefusalText(installations.error)}</p>}
    </>
  );
}

/** Which App this is and who owns it, once GitHub has answered for its key. */
function AppIdentity({ setup }: { setup: GitHubAppSetup }) {
  const app = setup.app;
  if (app === null) return null;
  const pages = githubAppPages(app.slug, app.owner);
  return <div className="flex flex-col gap-s2" data-app-identity="">
    <p className="t-body">{`This server’s App is ${app.name}${app.owner === null ? '' : `, owned by ${ownerWords(app.owner)}`}.`}</p>
    {app.owner !== null && <p className="t-small">{appSettingsLocation(app.owner)}</p>}
    <GitHubLinks links={[{ label: pages.settings === null ? 'Open the App on GitHub' : 'Open the App’s settings', href: pages.settings ?? pages.app }]} />
  </div>;
}

function Checklist({ setup }: { setup: GitHubAppSetup }) {
  const steps = githubAppChecklist(setup, window.location.origin);
  return <div className="flex flex-col gap-s3">
    <ol className="flex flex-col divide-y divide-line" aria-label="Repository access setup">
      {steps.map((step) => <li key={step.id} className="flex flex-col gap-s2 py-s3" data-step={step.id} data-state={step.state}>
        <div className="flex flex-wrap items-start gap-s2">
          <StatusChip tone={STATE[step.state].tone}>{STATE[step.state].label}</StatusChip>
          <span className="min-w-0 flex-1 t-body">{step.title}</span>
        </div>
        <StepBody step={step} />
        {step.id === 'installed' && <Unapproved setup={setup} />}
      </li>)}
    </ol>
  </div>;
}

/** Links to GitHub, each its own line and a fingertip tall. */
function GitHubLinks({ links }: { links: SetupLink[] }) {
  return <div className="flex flex-col items-start t-small">
    {links.map((link) => <ExternalLink key={link.href} href={link.href} className={tapTarget}>{link.label}</ExternalLink>)}
  </div>;
}

function StepBody({ step }: { step: SetupStep }) {
  return <>
    {step.detail.map((line) => <p key={line} className="t-small text-muted">{line}</p>)}
    {step.commands.map((command) => <CommandBlock key={command} command={command} />)}
    {step.links.length > 0 && <GitHubLinks links={step.links} />}
  </>;
}

/** Installations by accounts this server has not approved, each approved here with one press. */
function Unapproved({ setup }: { setup: GitHubAppSetup }) {
  const accounts = useGitHubAccountActions();
  const passes = useRemotePasses();
  const { unconnected } = useProjectConnections();
  const waiting = setup.installations !== null && 'list' in setup.installations
    ? setup.installations.list.filter((installation) => !installation.approved && !installation.suspended) : [];
  const approved = accounts.approve.data;
  if (waiting.length === 0 && !accounts.approve.error && approved === undefined) return null;
  return <div className="flex flex-col gap-s2">
    {waiting.map((installation) => <div key={installation.installationId} className="flex flex-wrap items-center justify-between gap-s3" data-installation={installation.installationId}>
      <span className="t-small">{`Installed by an account this server has not approved: ${ownerWords(installation.account)}`}</span>
      <Button pending={accounts.approve.isPending && accounts.approve.variables === installation.installationId}
        onClick={() => accounts.approve.mutate(installation.installationId, { onSuccess: (answer) => { if (answer.next !== null) passes.run(answer.next); } })}>Approve</Button>
    </div>)}
    {accounts.approve.error && <p role="alert" className="t-small text-bad">{settingsRefusalText(accounts.approve.error)}</p>}
    {passes.error !== null && <p role="alert" className="t-small text-bad">{settingsRefusalText(passes.error)}</p>}
    {approved !== undefined && <p role="status" className="t-small" data-connected="">
      {`Approved ${approved.account.login}. ${approved.notConnected !== undefined ? `No project was connected: ${approved.notConnected}`
        : approved.next !== null && !passes.done ? ASKING_GITHUB : connectedWords([...approved.connected, ...passes.connected], unconnected) ?? ''}`}
    </p>}
  </div>;
}

/** How many projects with no repository are named before the rest are counted. */
const UNCONNECTED_NAMED = 3;

/** What a look for matching repositories came to: what it connected, else the projects it found none for, else nothing to say. */
function connectedWords(connected: RemoteConnection[], unconnected: readonly string[]): string | null {
  if (connected.length === 0 && unconnected.length === 0) return null;
  if (connected.length === 0) {
    const more = unconnected.length - UNCONNECTED_NAMED;
    const named = listWords(more > 0 ? [...unconnected.slice(0, UNCONNECTED_NAMED), `${more} more`] : unconnected);
    return `Myco found no repository to connect for ${named}. Each project’s Settings → Repository says why.`;
  }
  return `Connected ${connected.map((entry) => `${entry.project} to ${entry.fullName}${renamedFrom(entry)}`).join(', ')}.`;
}

/** The name a Project's remote spells, when GitHub now names the repository otherwise: it was renamed. */
const renamedFrom = (entry: RemoteConnection): string =>
  githubRemoteMatchesFullName(entry.remote, entry.fullName) ? '' : ` (its remote names ${githubRemoteName(entry.remote)})`;

const ASKING_GITHUB = 'Asking GitHub which repositories the projects’ remotes name…';

/** One pass after another over the Projects an administrator joined, until none is left, with what each connected. */
function useRemotePasses() {
  const connect = useConnectByRemote();
  const [connected, setConnected] = useState<RemoteConnection[]>([]);
  const [done, setDone] = useState(false);
  const run = useCallback((after: string) => connect.mutate(after, {
    onSuccess: (answer) => {
      setConnected((before) => [...before, ...answer.connected]);
      if (typeof answer.next === 'string' && answer.next !== '') run(answer.next); else setDone(true);
    },
  }), [connect]);
  return { run, connected, done, error: connect.isError ? connect.error : null };
}

/**
 * Connects the Projects an administrator joined to the repository their remotes name, once the App can read it: each
 * time this page opens, and when GitHub has just returned an installation here, one pass after another until none is
 * left. It runs by itself; nothing here connects a Project another member joined.
 */
export function ConnectByRemote() {
  const { run, connected, done, error } = useRemotePasses();
  const { unconnected } = useProjectConnections();
  const location = useLocation();
  const navigate = useNavigate();
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    run('');
    const search = new URLSearchParams(location.search);
    if (!search.has(RETURNED_INSTALLATION_PARAM)) return;
    search.delete(RETURNED_INSTALLATION_PARAM);
    void navigate({ search: search.size === 0 ? '' : `?${search}`, hash: location.hash }, { replace: true });
  }, [run, navigate, location.search, location.hash]);
  const outcome = done ? connectedWords(connected, unconnected) : null;
  return <div className="flex flex-col gap-s2" data-connect-by-remote="">
    <p className="t-small text-muted">{INSTALL_WORDS.connects}</p>
    {error !== null && <p role="alert" className="t-small text-bad">{settingsRefusalText(error)}</p>}
    {error === null && !done && <p role="status" className="t-small text-muted">{ASKING_GITHUB}</p>}
    {outcome !== null && <p role="status" className="t-small" data-connected="">{outcome}</p>}
  </div>;
}
