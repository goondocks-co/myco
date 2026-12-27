/** Recovery words shared by the terminal and dashboard. */
export const SPORE_IMPORT_GUIDANCE =
  'An admin can turn on Allow spore import in Settings → Advanced → New repositories and past sessions (off by default), '
  + 'then run myco import --legacy <vault> on the machine that holds the vault.';
export const LEGACY_CUTOVER_SCOPE = 'Spores stay in the 1.4 vault unless an admin allows spore import.';
export const LEGACY_AGENT_DEFERRAL =
  'Agent setup is deferred because retained Myco 1.4 history has no complete migration receipt. '
  + 'Run myco setup --cutover to review and move it, or preview manually with myco cutover --dry-run.';
export const cutoverAbsentFolder = (projectId: string, root: string | null): string =>
  `${projectId}: folder ${root ?? '(not recorded)'} is absent or unsafe; vault history only. Use --map <dir>=<root> for retained transcripts.`;
export const cutoverForeignBinding = (projectId: string, root: string, boundTo: string, serverUrl: string): string =>
  `${projectId}: ${root} is bound to ${boundTo}; repository route and transcripts stay there. Vault history goes to ${serverUrl}.`;
export const cutoverMissingProject = (projectId: string, serverUrl: string): string =>
  `${projectId}: ${serverUrl} holds no project you can reach for this 1.4 history, and only an administrator of that server can create it. An administrator must run the move. Or send the history to another Myco with --route ${projectId}=<address>, or leave the 1.4 data where it is with --skip ${projectId}.`;
/** One line of a cutover preview: a project the server does not hold yet, and where its folder's address stays. */
export const cutoverWillCreate = ({ projectId, name, serverUrl, remote, heldBy }: { projectId: string; name: string; serverUrl: string; remote: string | null; heldBy: { projectId: string; name: string } | null }): string =>
  `would create the project ${name} (${projectId}) on ${serverUrl}, ${remote !== null ? `with the repository address ${remote}, unless another project on that server already has it`
    : heldBy === null ? 'with no repository address'
      : `without its repository's address, which the project ${heldBy.name} (${heldBy.projectId}) already has. Work captured there stays there; the 1.4 history goes to its own project, and nothing is merged`}`;
const UNANSWERED_DESTINATION: Readonly<Record<string, (serverUrl: string) => string>> = {
  pending: serverUrl => `${serverUrl} took too long to answer. Try again in a few minutes.`,
  unavailable: serverUrl => `${serverUrl} could not be reached, or could not answer. Check the address and that the server is running.`,
  'sign-in-required': serverUrl => `this machine's sign-in to ${serverUrl} has ended. Run myco login ${serverUrl}.`,
  'update-required': serverUrl => `${serverUrl} runs a version of Myco that cannot answer what the move asks. Update that server with myco server update.`,
  project_archived: serverUrl => `its project on ${serverUrl} is archived, so it takes no history. Restore the project on the dashboard, or leave the 1.4 data where it is with --skip.`,
};
/** Why a server did not say whether it holds a project, with what it answered where that says more. */
export const cutoverUnansweredDestination = (serverUrl: string, cause: string, answered?: string): string =>
  answered === undefined ? (UNANSWERED_DESTINATION[cause] ?? UNANSWERED_DESTINATION.unavailable!)(serverUrl) : `${serverUrl} answered with an error (${answered}).`;
export const cutoverCreationRefused = (projectId: string, serverUrl: string, why: string, lost: boolean): string =>
  `${projectId}: ${lost ? `${serverUrl} did not confirm that it created the project` : `the project was not created on ${serverUrl}`}: ${why.replace(/[.]?$/, '.')}`;
/** What a move that stopped while creating projects left on its servers. A creation whose answer was lost may have landed. */
export const cutoverCreatedProjects = (created: readonly string[], lost: boolean): string => [
  ...(lost ? ['It may have been created all the same; the next run finds it.'] : []),
  ...(created.length > 0 ? [`Created before it stopped, and still empty: ${created.join(', ')}.`] : lost ? [] : ['No project was created.']),
  'Myco 1.4, its data and your agent settings are unchanged.',
].join(' ');
export type CodexInstallationRule = 'root' | 'contains-home' | 'contains-run' | 'contains-temp' | 'overlaps-codex-login' | 'overlaps-myco-home' | 'overlaps-codex-home' | 'windows-sandbox';
const CODEX_INSTALLATION_REASONS: Readonly<Record<Exclude<CodexInstallationRule, 'windows-sandbox'>, string>> = {
  root: 'is the filesystem root',
  'contains-home': 'contains your home folder',
  'contains-run': 'contains the run folder',
  'contains-temp': 'contains a temporary folder',
  'overlaps-codex-login': "overlaps Codex's login folder",
  'overlaps-myco-home': "overlaps Myco's folder",
  'overlaps-codex-home': "overlaps the run's Codex home",
};
export const codexInstallationRefusal = (directory: string, rule: CodexInstallationRule): string => rule === 'windows-sandbox'
  ? "Codex can't keep a job inside Myco's limits on this Windows. It needs Windows 11 24H2 or later with current updates, and a current Codex. Update both, or use another agent on this machine."
  : `Myco won't run Codex from ${directory}: that folder ${CODEX_INSTALLATION_REASONS[rule]}, so a run could reach what it must not. Install Codex somewhere narrower (for example npm install -g @openai/codex), then check myco runner status.`;
export const DOCTOR_SIGN_IN = 'this machine has joined no Myco. Run `myco setup`.';
export const DOCTOR_REFUSED_HOOK_REPAIR = 'Run `myco member provision` to rewrite the hooks Myco installed; start a new agent session to check capture.';
export const OWNER_SETUP_COMMAND = 'myco setup';
export const OWNER_UNCLAIMED = `This Myco has no owner yet, so nobody can approve this machine. Whoever created it must run ${OWNER_SETUP_COMMAND} on the machine that created it, then open and complete the fresh owner link.`;
export const OWNER_LINK_DENIED = `This owner link has expired or was already used. On the machine that created this Myco, run ${OWNER_SETUP_COMMAND} again for a fresh link, then open and complete it.`;
export const SIGN_IN_RESTART = {
  title: 'Start GitHub sign-in again',
  reason: `Sign-in may have taken too long. Reopen the original link and sign in again. If your owner link has expired, run ${OWNER_SETUP_COMMAND} again on the machine that created this Myco for a fresh link.`,
} as const;
export const SIGN_IN_REFUSED_BY_GITHUB = (answer: string): string => `GitHub did not complete this sign-in (it answered ${answer}). Reopen the original link and sign in again. In the first minutes after a sign-in app is registered this can fail; wait a minute before trying again. If your owner link has expired, run ${OWNER_SETUP_COMMAND} again on the machine that created this Myco for a fresh link.`;
export const SIGN_IN_GITHUB_BUSY = (answer: string, seconds: number | null): string => `GitHub did not take this sign-in (it answered ${answer}), so nobody was signed in. GitHub is limiting or failing requests from this server; your account and this Myco’s sign-in setup are not the cause. ${seconds === null ? 'Wait a minute' : seconds < 120 ? `Wait ${seconds} seconds` : `Wait ${Math.ceil(seconds / 60)} minutes`}, then sign in again.`;
export const SIGN_IN_AGAIN = 'Sign in again';
export const SIGN_IN_UNCONFIGURED = (origin: string): string => `GitHub sign-in is not set up for this Myco (${origin}). On the machine that created it, run ${OWNER_SETUP_COMMAND} to finish sign-in, then reload this page. Manual path: myco server github-app --target local --url ${origin} for self-hosting, or myco server github-app --target cloudflare --url ${origin} for Cloudflare.`;
export const ACCOUNT_UNLINKED = 'Your GitHub account is not connected to a member of this Myco. Ask an owner or admin to connect it from Settings › People and machines, then open the link they send while signed in to this account.';
/** What a person without access reads of their own account, wherever they meet it. */
export const ACCESS_ENDED = 'Your access to this server has ended. Ask the server’s owner to re-admit you: this GitHub account then signs in again, and you sign in again on each of your machines.';
export const SIGN_IN_WAIT = 'If nobody approves within 10 minutes, this stops; the approval page says what is missing.';
export const SETUP_CREATE_GUIDANCE = {
  loopbackOnly: 'Guided local setup is loopback only. Keep this Myco’s configuration and use myco server status --target local.',
  addressMissing: 'Cloudflare has not reported your Myco’s address; run myco server status --target cloudflare, then myco setup again.',
  signInPending: 'GitHub sign-in is not answering yet; check myco server status --target cloudflare, then run myco setup again.',
  ownerPending: 'Owner linking is pending; run myco setup again when ready.',
  ownerExpired: 'Owner link expired; run myco setup again to make a fresh link.',
  ownerMissing: 'No owner link was issued; run myco server setup-owner, then myco setup again.',
} as const;
export const START_SLOW_DOWN = 'Too many requests. Wait a minute, then run the command again.';
export const RUNNER_NEEDS_ADMIN = 'Only the owner or an admin can register a runner. Ask one to open the approval page and approve your code, then run myco runner register again.';
export const DEVICE_MEMBERSHIP_REFUSAL = 'You cannot approve this request with your current membership. Ask the owner or an admin to approve a runner; sign in with your linked GitHub account to approve your own machine.';
export const DEVICE_CODE_REFUSAL = 'This code has expired, was already used, or does not match. Run myco login again for a machine code, or myco runner register for a runner code.';
/** A machine another member holds, as the approval page says it: that member's sign-in is the only one it takes. */
export const DEVICE_MACHINE_CLAIMED_REFUSAL = 'This machine belongs to another member of this server, so you cannot approve it. Its member signs in here with their own GitHub account and approves this code. If they can’t sign in here, an admin opens Manage beside their name under Settings › People and machines, chooses Add a machine for them, and sends them that link.';
/** How a computer gets Myco, by system: the same two lines the README and the quickstart give. */
export const INSTALL_COMMANDS = {
  unix: 'curl -fsSL https://myco.sh/install.sh | sh',
  windows: 'irm https://myco.sh/install.ps1 | iex',
} as const;
export const LINK_REFUSALS: Readonly<Record<string, string>> = {
  owner_link_denied: OWNER_LINK_DENIED,
  link_denied: 'This link has expired or was already used. Ask whoever gave it to you for a fresh one, then open it.',
  identity_taken: 'This GitHub account is already connected to another member. Sign out and open this link with the GitHub account meant for it.',
  account_removed: ACCESS_ENDED,
  member_linked: 'That member already has a GitHub account connected. Ask the server operator to recover access to that account.',
  member_revoked: 'The person this link was made for has no access to this server. Ask the server’s owner to re-admit them. A GitHub account they connected before then signs in by itself; without one they need a new link.',
  link_requires_admin: ACCOUNT_UNLINKED,
};
export const noOwnerSignIn = (url: string): string => `${url} has no owner yet, so nobody can approve this machine. Whoever created it finishes with ${OWNER_SETUP_COMMAND} on the machine that created it, then run myco setup --join ${url}.`;

export const LOCAL_SERVER_STOP = 'Stop the service with myco server uninstall --target local, or press Ctrl-C in the terminal running the server.';

export function ownerLinkNext(url: string, target: 'local' | 'cloudflare'): string {
  const steps = [
    ...(target === 'local' ? ['Start the server with myco server install --target local.'] : []),
    'Open the private link above, sign in with GitHub and choose Connect this account.',
    `On each machine you use, run myco login ${new URL(url).origin}.`,
  ];
  const retry = `run myco server setup-owner --target ${target} again for a new link.`;
  return [
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    `If the link expires, ${target === 'local' ? `stop any running server before making a new link. ${LOCAL_SERVER_STOP} Then ` : ''}${retry}`,
  ].join('\n');
}
export const LOCAL_OWNER_NEXT = "While it's stopped: myco server setup-owner --target local. Then start it: myco server install --target local.";
export const toolsStayOnDeploymentGuidance = (agent: string, url: string): { problem: string; remedy: string } => ({
  problem: `${agent}'s Myco tools stay on ${url}; one machine can't point them at two Mycos yet. Capture goes to the right one.`,
  remedy: 'Run myco doctor from this repository to check capture.',
});
export const runnerCheckIn = (offered: readonly string[], withheld: readonly string[], at: number): string =>
  `Checked in: offering ${offered.join(', ') || 'none'}; unavailable: ${withheld.join(', ') || 'none'} (checked ${new Date(at).toISOString()}).${offered.length === 0 ? ' Run myco runner doctor to check which coding agents can run.' : ''}`;

/** Where a member changes this machine's capture settings in the dashboard. */
export const MACHINE_SETTINGS_CONTROLS = { page: 'Settings › People and machines', path: '/settings/people', action: 'Change folders' } as const;
export const machineSettingsLocation = (serverUrl: string | null): string =>
  `the dashboard${serverUrl === null ? '' : ` (${serverUrl}${MACHINE_SETTINGS_CONTROLS.path})`}, under ${MACHINE_SETTINGS_CONTROLS.page}: open this machine and choose ${MACHINE_SETTINGS_CONTROLS.action}`;

/** The machine's global tools use this Deployment; capture keeps its own routing. */
export const harnessToolsElsewhere = (harness: string, machine: string, address?: string): string =>
  `${harness}'s Myco tools on ${machine} use ${address === undefined ? 'another Myco' : address.replace(/^https?:\/\//, '').replace(/\/$/, '')}`;
