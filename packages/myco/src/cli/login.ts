import { normalizeMemberServerAddress, MEMBER_SERVER_URL_RULE } from '../member/server-url.js';
import { ACCEPT_VALUE } from '@goondocks/myco-shared/sharing';
import { ACCEPT_FLAG, acceptInvitation } from './accept-invitation.js';
import { personReads } from './left-behind.js';
import { deviceLogin } from './device-login.js';
import { CAPTURE_FOLDER_FLAG, captureFoldersWords, flaggedFolders, NO_CAPTURE_FOLDERS_FLAG, settleCaptureFolders } from '../setup/capture-folders.js';
import { askOnTerminal, type Ask } from '../setup/prompt.js';
import { seedMachineSettings } from '../member/machine-settings.js';
import { readDefaultDeployment, recordDefaultDeployment } from '../member/default-deployment.js';
import { MACHINE_IDENTITY_NOTE, rejoinHint } from '@goondocks/myco-shared/member-protocol';
import { getMachineId } from '../machine-id.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { hostname, platform } from 'node:os';
import { memberHomeFor, pinnedHomeLine } from '../member/home-for-folder.js';
import { resolveMemberProjectRoot } from '../member/credential.js';
import { exchangeJoinCode, machineNameOf, parseJoinCode, recordJoinAnswer, runtimeLabelOf, JOIN_CODE_REFUSALS } from '../member/join-code.js';
import type { WorkerServiceDeps } from './worker-service.js';
import { withSignInCapture } from './signin-capture.js';
import { drainEntryBacklog, handOver } from '../member/backlog.js';
import { JOIN_BUCKET } from '../member/auto-join.js';
import { kickHelper } from '../member/helper.js';
import { heldJoinsWait } from '../member/pending.js';
import { foldersAwaitingProject, listLeftRepositories } from '../member/auto-join.js';
import { keptCaptureNext } from '../member/project-gone.js';
import type { DetachedSpawn } from '../runtime/spawn-detached.js';
import { deploymentUrl, listRegistryEntries, readRegistryEntry } from '../member/registry.js';
import { signedInServerLines } from './signed-in-servers.js';
import { detectedProvisionLines, provisionDetectedAgents, recordNoAgents, MemberRepairBusyError } from './member.js';
import { legacyMigrationState } from '@myco/member/legacy-migration.js';
import { legacyCaptureGuidance } from '@myco/cli/legacy-capture.js';

export const LOGIN_HELP = `Usage: myco login <server-url-or-invite-link>

Signs this machine in to a Myco deployment. Run:

  myco login myco.example.com
  myco login https://myco.example.com

Open the printed URL on any machine signed in to the dashboard, check the code
and machine details, and approve. This terminal waits for approval. No browser
is needed here, so it works over SSH. Bare addresses default to HTTPS.

An invite link still works:

  myco login https://myco.example.com/join#<key>

An invite link makes you a member and signs this machine in. This command first
shows which projects you join and what your computer will send, and asks. Answer
no and the link stays unused. A link works once and expires. If yours is refused,
ask for a fresh one. A link for another machine of yours asks nothing.

Options:
  --root <dir>   Sign in to the Myco home this folder uses. Defaults to the
                 folder you are in.
  --no-agents    Sign in without setting up your agents. Set them up later
                 with \`myco member provision\`.
  --default      Make this deployment the one new repositories join, when
                 this machine is signed in to another already.
  --capture-folder <dir>
                 A folder whose repositories this machine captures by itself,
                 such as ~/code; repeat for several. Saved as this machine's
                 setting, which the dashboard shows and changes.
  --no-capture-folders
                 Capture no repository by itself, without being asked.

  --accept <value>
                 Accept what joining shares, where nobody can be asked. Run the
                 command without it first: it prints the text and the value. If
                 you are an agent, show the person the text and let them decide.

Every agent installed on this machine (Claude Code, Codex, Cursor, Grok Build, OpenCode, ...)
is set up to capture. An agent whose settings belong to another Myco
installation is left as it is and named.

The first sign-in asks which folders hold the repositories this machine captures
by itself. A git repository under one joins the deployment the first time an
agent works in it: the project that already holds its remote, or a new one named
after the folder. With no folder, or with no terminal to ask in, each repository
waits in Needs you until you connect it, or run \`myco member join\` inside it.

In a sandbox or a CI job, set MYCO_JOIN_CODE to a sandbox link instead of running
this command. An administrator creates one for a project. The first agent session
redeems it and captures to that project only.
`;

export interface LoginDeps {
  /** Bound waiting for the agent setup lease. */
  provisionTimeoutMs?: number;
  /** Deferral leaves the agent choice unrecorded for a later provisioning step. */
  provision?: 'now' | 'defer';
  /** Set by guided setup, which settles the capture folders and says what they are itself. */
  setupCapture?: { connectsProject: boolean };
  /** How the person runs this again with the same invite link; by default, the same command. */
  again?: string;
  /** Whether a person reads the output; by default, whether it is a terminal no agent's session is known to have opened. */
  terminal?: boolean;
  /** Asks whether what joining shares is accepted, and which folders to capture; defaults to the terminal, which answers nothing where there is none. */
  ask?: Ask;
  fetch?: typeof fetch;
  now?: () => number;
  cwd?: string;
  mycoHome?: string;
  machineId?: string;
  /** This machine's host name, sent as the name the machine shows under; defaults to `os.hostname()`. */
  hostname?: () => string;
  os?: () => string;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
  /** Starts a helper; defaults to a detached process. */
  spawn?: DetachedSpawn;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** Optional executor adapter; login never installs a service. */
  worker?: WorkerServiceDeps;
  /** The agents installed on this machine; defaults to `detectMachineInstalledSymbionts`. */
  agents?: () => string[];
  /** Where agent hooks are written from; defaults to the real package root. */
  packageRoot?: string;
}

interface LoginArgs {
  url?: string;
  root?: string;
  noAgents?: boolean;
  makeDefault?: boolean;
  folders?: string[];
  accept?: string;
  error?: string;
}

function parseArgs(args: readonly string[]): LoginArgs {
  const parsed: LoginArgs = {};
  // The first complaint is the one reported, and no message quotes an argument's
  // value: the link IS the secret, and a diagnostic that echoes it leaves it in
  // the terminal scrollback for as long as that window lives.
  const refuse = (message: string): void => { if (parsed.error === undefined) parsed.error = message; };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--root') {
      const next = args[++i];
      if (next === undefined || next.startsWith('--')) refuse('--root needs a value');
      else parsed.root = next;
    } else if (arg === ACCEPT_FLAG) {
      const next = args[++i];
      if (next === undefined || !ACCEPT_VALUE.test(next)) refuse(`${ACCEPT_FLAG} needs the value this command printed with the text`);
      else parsed.accept = next;
    } else if (arg === '--no-agents') {
      parsed.noAgents = true;
    } else if (arg === '--default') {
      parsed.makeDefault = true;
    } else if (arg === CAPTURE_FOLDER_FLAG || arg === NO_CAPTURE_FOLDERS_FLAG) {
      const next = arg === CAPTURE_FOLDER_FLAG ? args[++i] : null;
      if (next === undefined || next?.startsWith('--')) { refuse(`${arg} needs a value`); continue; }
      const flagged = flaggedFolders(parsed.folders, next);
      if ('refusal' in flagged) refuse(flagged.refusal);
      else parsed.folders = flagged.folders;
    } else if (arg.startsWith('-')) {
      refuse(`unknown option ${arg.split('=')[0]}`);
    } else if (parsed.url === undefined) {
      parsed.url = arg;
    } else {
      refuse('login takes one Deployment address or invite link');
    }
  }
  return parsed;
}

/** The folders this sign-in leaves disconnected from the Deployment, and what connects each again: its Project taking the person in, or a join by hand. */
function disconnectedLines(serverUrl: string, mycoHome: string): string[] {
  const server = deploymentUrl(serverUrl);
  const lines = foldersAwaitingProject(mycoHome).filter(folder => deploymentUrl(folder.serverUrl) === server)
    .map(folder => `${folder.root} is disconnected: you were not in its Project. ${keptCaptureNext(folder, mycoHome)}`);
  const byHand = listLeftRepositories(mycoHome).flatMap(mark => 'error' in mark || mark.projectGone || !mark.explicitJoinOnly || mark.root === undefined
    || mark.serverUrl === undefined || deploymentUrl(mark.serverUrl) !== server || !existsSync(mark.root) ? [] : [mark.root]);
  if (byHand.length > 0) lines.push(`${byHand.join(', ')}: disconnected until you run \`myco member join\` there, which also sends what was kept.`);
  return lines;
}

/**
 * Sign in through a device approval or invite link, and report whether it worked.
 *
 * The outcome is RETURNED, never written to `process.exitCode` here. A verb that
 * stamps the process it runs in cannot be called twice in one process, and the
 * dispatcher is the one place that knows this invocation is the process's whole
 * purpose. `cli.ts` turns a false here into the exit status.
 */
export async function run(args: readonly string[], deps: LoginDeps = {}): Promise<boolean> {
  const out = deps.stdout ?? ((l) => process.stdout.write(`${l}\n`));
  const err = deps.stderr ?? ((l) => process.stderr.write(`${l}\n`));
  const fail = (line: string): boolean => { err(`myco login: ${line}`); return false; };

  const parsed = parseArgs(args);
  if (parsed.error) return fail(parsed.error);
  if (!parsed.url) { err(LOGIN_HELP.trimEnd()); return false; }

  const address = normalizeMemberServerAddress(parsed.url);
  if (address === null) {
    if (parsed.url.includes('#')) {
      const invalidLink = parseJoinCode(parsed.url);
      if ('error' in invalidLink) return fail(JOIN_CODE_REFUSALS[invalidLink.error]);
    }
    return fail(`a Deployment address must be ${MEMBER_SERVER_URL_RULE}, with no account or password`);
  }
  const invite = address.hash !== '' || address.pathname.replace(/\/+$/, '') !== '';
  const code = invite ? parseJoinCode(address.href) : { serverUrl: address.origin };
  if ('error' in code) return fail(JOIN_CODE_REFUSALS[code.error]);
  if (!invite && address.search !== '') return fail('a Deployment address must carry no query');

  const folder = path.resolve(parsed.root ?? deps.cwd ?? process.cwd());
  const chosen = deps.mycoHome === undefined ? memberHomeFor(folder) : null;
  const mycoHome = deps.mycoHome ?? chosen!.home;
  const { loginRecovery } = await import('./server-operator.js');
  const recovery = loginRecovery(mycoHome, address.origin);
  if (recovery) return fail(recovery);
  const machineId = deps.machineId ?? getMachineId();
  const runtimeLabel = runtimeLabelOf((deps.hostname ?? hostname)());
  if (parsed.accept !== undefined && !('key' in code)) return fail(`${ACCEPT_FLAG} goes with an invite link`);
  const accepting = 'key' in code ? await acceptInvitation(code, { fetch: deps.fetch, ask: deps.ask ?? (personReads(deps) ? askOnTerminal : null), accept: parsed.accept, out, again: deps.again }) : {};
  if ('refused' in accepting) return fail(accepting.refused);
  const exchange = 'key' in code
    ? await exchangeJoinCode(code, { fetch: deps.fetch, machineId, runtimeKind: 'persistent', runtimeLabel, accepted: accepting.accepted })
    : await deviceLogin(code.serverUrl, { machineId, machineName: machineNameOf((deps.hostname ?? hostname)()), os: (deps.os ?? platform)() },
      { fetch: deps.fetch, stdout: out, sleep: deps.sleep, clock: deps.clock });
  if (!exchange.ok) {
    // This machine's identity is its member's for as long as that member stands, whatever became of its credential.
    if (exchange.code === 'identity_claimed') return fail(`this machine already belongs to a member of ${code.serverUrl} (identity_claimed) — ${rejoinHint(code.serverUrl)}. ${MACHINE_IDENTITY_NOTE}.`);
    return fail(`${exchange.reason} (${exchange.code})`);
  }

  const answer = exchange.answer;
  recordJoinAnswer(code, answer, { mycoHome, now: deps.now?.() ?? Date.now(), machineId });
  const isDefault = recordDefaultDeployment(code.serverUrl, { mycoHome, now: deps.now?.() ?? Date.now(), replace: parsed.makeDefault });
  const pinned = chosen === null ? null : pinnedHomeLine(chosen, folder);
  if (pinned !== null) out(pinned);
  out(`Signed in to ${code.serverUrl}${answer.memberLabel ? ` as ${answer.memberLabel}` : ''} (${answer.owner === true ? 'owner' : answer.role}).`);
  out(`Signed in to the wrong Myco? \`myco logout ${code.serverUrl}\` removes this machine from it.`);
  // The settings the Deployment holds for this machine are cached before the first session reads them.
  if (deps.setupCapture) await seedMachineSettings({ serverUrl: code.serverUrl, token: answer.token }, { mycoHome, fetch: deps.fetch });
  else await settleCaptureFolders(code.serverUrl, { mycoHome, fetch: deps.fetch, now: deps.now, ask: isDefault ? deps.ask ?? askOnTerminal : null, folders: parsed.folders, stdout: out });
  const entries = listRegistryEntries(mycoHome).filter((entry) => deploymentUrl(entry.serverUrl) === deploymentUrl(code.serverUrl));
  if (entries.length === 0 && !deps.setupCapture?.connectsProject) {
    const here = readRegistryEntry(resolveMemberProjectRoot(folder), mycoHome), join = `\`myco member join${isDefault && here === null ? '' : ` ${deploymentUrl(code.serverUrl)}`}\``;
    out(here === null ? `  No repository connected yet. Connect one with ${join} inside it.`
      : `  ${here.root} still sends its sessions to ${deploymentUrl(here.serverUrl)}. To send them to ${deploymentUrl(code.serverUrl)} instead, run ${join} in it.`);
  }
  const held = readDefaultDeployment(mycoHome);
  // A repository met for the first time follows the folders of the Deployment new ones join, and of no other.
  if (!isDefault && held !== null) out(`  New repositories keep joining ${held.serverUrl}, by the folders set there; \`myco login --default ${deploymentUrl(code.serverUrl)}\` makes ${deploymentUrl(code.serverUrl)} the one they join, by its own folders.`);
  else if (!deps.setupCapture) out(`  ${captureFoldersWords(code.serverUrl, mycoHome)}`);
  // Provisioning is separate from sign-in and preserves other installations' settings.
  const migration = legacyCaptureGuidance(legacyMigrationState(mycoHome));
  if (migration.hint !== null) out(migration.hint);
  if (parsed.noAgents) recordNoAgents(mycoHome, code.serverUrl);
  else if (deps.provision !== 'defer') {
    if (migration.deferral !== null) {
      out(migration.deferral);
      if (migration.warning !== null) out(migration.warning);
    }
    else {
      try {
        const found = provisionDetectedAgents(mycoHome, code.serverUrl, null, { packageRoot: deps.packageRoot, agents: deps.agents, timeoutMs: deps.provisionTimeoutMs });
        for (const line of detectedProvisionLines(found)) out(`  ${line}`);
      } catch (error) {
        if (!(error instanceof MemberRepairBusyError)) throw error;
        out("Myco is updating this machine's agents; run myco member provision when it finishes.");
      }
    }
  }

  const now = deps.now ?? Date.now;
  if (heldJoinsWait({ mycoHome, now: now() })) kickHelper({ projectId: JOIN_BUCKET, mycoHome, spawn: deps.spawn, now });
  if (deps.setupCapture) return true;
  for (const line of signedInServerLines(mycoHome, now(), deps)) out(line);
  for (const line of disconnectedLines(code.serverUrl, mycoHome)) err(`  ${line}`);
  if (entries.length === 0) return true;
  await withSignInCapture({ fetch: deps.fetch, now, stdout: out }, async capture => {
    const { fetch: fetchImpl, budget, signal } = capture;
    const deadline = budget.deadline;
    for (const entry of entries) {
      if (now() >= deadline || signal.aborted) {
        err('  Some capture is still waiting; `myco member drain` retries it.');
        break;
      }
      try {
        const backlog = await drainEntryBacklog(entry, { mycoHome, fetch: fetchImpl, now, machineId, budget });
        handOver(entry, { mycoHome, now, spawn: deps.spawn });
        const delivered = backlog.sessions.filter((s) => (s.events?.acked ?? 0) > 0 || (typeof s.transcripts === 'object' && s.transcripts.shipped > 0)).length;
        if (delivered > 0) out(`  Delivered ${delivered} session(s) captured in ${entry.root} while this machine could not reach the deployment.`);
        if (backlog.endedBy === 'retired') err(`  You are not in the Project ${entry.root} was connected to, so Myco stopped capturing there and keeps what it holds. ${keptCaptureNext(entry, mycoHome)}`);
        else if (backlog.endedBy === 'budget') out(`  The rest of what was captured in ${entry.root} is sent the next time an agent works there, or now with \`myco member drain\` in it.`);
        else if (backlog.endedBy !== 'done') err(`  Some capture in ${entry.root} is still waiting (${backlog.endedBy}); \`myco member drain\` retries it.`);
      } catch (error) {
        err(`  Could not deliver waiting capture in ${entry.root} (${(error as Error).message}); \`myco member drain\` retries it.`);
      }
    }
  });
  return true;
}
