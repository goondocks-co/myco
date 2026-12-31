import { count } from '@goondocks/myco-shared/count-words';
import { LEGACY_TRANSCRIPTS_NOT_IMPORTED } from './legacy-capture.js';
import { captureHealthChecks, retiredCaptureChecks, waitingMemberChecks } from './doctor-capture.js';
import { doctorOutput, EARLIER_SERVER, NO_AGENT_HERE } from './doctor-output.js';
import { doctorDeploymentRequest, doctorDeploymentFailure, doctorDeploymentHealth } from '@myco/cli/doctor-deployment.js';
import { managedMemberHarnesses, memberProvisionTarget, memberHarnessStatus } from '@myco/cli/member.js';
/** Home diagnostics and the current repository's Deployment checks. No repairs are performed. */
import { readUpdateNotice } from '../upgrade/check-cache.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { harnessToolsElsewhere } from '@goondocks/myco-shared/setup-guidance';
import { commandLine } from '@goondocks/myco-shared/shell-command';
import { SIGNAL_CHECKS, type SignalKind } from '@goondocks/myco-shared/signals';
import { signalsContract } from '@goondocks/myco-shared/signals-contract';
import { DOCTOR_SIGN_IN, DOCTOR_REFUSED_HOOK_REPAIR } from '@goondocks/myco-shared/setup-guidance';
import { withoutCredentialFlag } from '../mcp/deployment-upstream.js';
import type { CredentialSource } from '../member/constants.js';
import { rejoinHint } from '../member/delivery-notice.js';
import { observationInstant as iso, observeProjectCapture, observeRunnerService, repositoryFolder } from '@myco/cli/home-observations.js';
import { readRefusedHook, REFUSED_HOOK_KINDS, refusedHookAdvice, refusedHookWords } from '../member/refused-hooks.js';
import { deploymentUrl, listDeploymentMembershipsResult, listRegistryEntriesResult, readRegistryEntryResult, registryConflictWords, type RegistryEntry } from '../member/registry.js';
import { MemberSpool, observeRetirement } from '../member/capture-observations.js';
import { captureQueue } from '../member/capture-health.js';
import { heldCaptureSessionsForRoot } from '../member/pending.js';
import { rootIdentityMayMatch } from '../utils/git-files.js';
import { loadManifests, resolvePackageRoot } from '../symbionts/detect.js';
import { repositoryMycoEntries } from '@myco/symbionts/repository-entries.js';
import { SymbiontInstaller, MemberProvisionConflictError, MemberMcpConflictError } from '../symbionts/installer.js';
import { joinSentences } from '@myco/utils/sentences.js';
import { captureFoldersWords } from '@myco/setup/capture-folders.js';
import { readProvisionRecord, UnreadableProvisionRecordError } from '../symbionts/member-provision-record.js';
import { pathInSettingsFolder } from '../member/settings-folder-paths.js';
import { missingMemberSkills } from '../symbionts/member-skill-links.js';
import { excludedVariableFolder, folderOriginWords, folderWords, harnessSettingsFolders, missingSettingsFolders, rejectedSettingsFolders, withSettingsFolderSnapshot } from '../symbionts/settings-folders.js';
import { FORGET_SETTINGS_FOLDER_FLAG, SETTINGS_FOLDER_FLAG } from './flags.js';
import { getPluginVersion } from '../version.js';
import { checkInstallation, checkAutomaticUpdate, checkMemberMcpResolution, checkWorkerServices, type DoctorCheck } from './doctor-member.js';
import { envOf, homeOf, membershipProblem, openDeployment, rootOf, type DeploymentHandle, type MemberVerbDeps } from './deployment-reader.js';
import type { WorkerServiceDeps } from './worker-service.js';
import { readDefaultDeployment } from '../member/default-deployment.js';
import { signedInServerLines } from './signed-in-servers.js';
import { autoJoinIdentityIssues, listLeftRepositories, pendingImportHolds } from '../member/auto-join.js';
import { pathIsAbsent } from '../member/store.js';
import { listRunnerRecords, isLiveRunner } from '../runner/runner-registry.js';
import { legacyMigrationState } from '../member/legacy-migration.js';
import { leftBehindLines, personReads } from './left-behind.js';
import { observeLegacyStrayHistory } from '../member/legacy-strays.js';
import { legacyVaultFiles } from '../member/home-role.js';
import { peekDeploymentRecord, resolveWrangler, wranglerToolLine } from '@myco/server/cloudflare.js';
import type { CommandRunner } from '@myco/server/runner.js';
import { readSetupFile } from '@myco/setup/answers.js';
import { defaultMycoHome } from '../paths/home.js';

export interface MemberDoctorDeps extends MemberVerbDeps {
  cloudflareRunner?: CommandRunner;
  /** The worker service probe's own dependencies (service runner, platform). */
  worker?: WorkerServiceDeps;
  /** The directory the symbiont templates are read from. */
  packageRoot?: string;
  /** Whether a person reads the output; by default, whether it is a terminal no agent's session is known to have opened. */
  terminal?: boolean;
}

const USAGE = 'Usage: myco doctor [--all]';


const row = (name: string, status: DoctorCheck['status'], detail: string, summary?: string): DoctorCheck => ({ name, status, detail, summary, fixable: false });

function absentRepositoryChecks(entry: RegistryEntry, home: string, now: number): DoctorCheck[] {
  const folder = entry.displayRoot && rootIdentityMayMatch(entry.displayRoot, entry.root) ? entry.displayRoot : entry.root;
  const leave = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(folder) ? 'myco member leave --root <path>'
    : process.platform === 'win32' ? `myco member leave --root '${folder.replaceAll("'", "''")}'`
      : commandLine(['myco', 'member', 'leave', '--root', folder]);
  const checks = [row('Repository', 'warn', `${folder}: the folder is not there now. If you deleted or moved it, run \`${leave}\` to end its connection. Sessions already delivered stay in the Project.`)];
  const spool = new MemberSpool(entry, { mycoHome: home, initialize: false, createReadLocks: false });
  const queue = captureQueue(spool, now);
  if (queue.sessions > 0 || !queue.readable) {
    const drain = commandLine(['myco', 'member', 'drain', '--server', entry.serverUrl, '--project', entry.projectId]);
    checks.push(row('Capture backlog', queue.readable ? 'info' : 'warn',
      `${folder}: ${queue.readable ? '' : 'at least '}${queue.sessions} Project session(s) waiting to deliver (${queue.events} with events, ${queue.transcripts} with transcripts).${queue.readable ? '' : ' Some capture could not be checked.'} Run \`${drain}\`.`));
  }
  try {
    const held = heldCaptureSessionsForRoot(entry.root, home);
    if (held > 0) checks.push(row('Capture backlog', 'info', `${folder}: ${held} session(s) held locally before the repository connected. Ending this connection discards its held capture.`));
  } catch (error) {
    checks.push(row('Capture backlog', 'warn', `${folder}: could not check capture held locally before the repository connected. ${error instanceof Error ? error.message : String(error)}`));
  }
  return checks;
}

/** The program a hook command runs: its first word after any `NAME=value` assignments, unquoted. */
export function hookExecutable(command: string): string | null {
  const words = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const program = words.find((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  return program === undefined ? null : program.replace(/^(["'])(.*)\1$/, '$2');
}

/** Why a hook's program cannot run, or null when it can. */
function programProblem(program: string): string | null {
  if (!path.isAbsolute(program)) return null;
  try {
    fs.accessSync(program, fs.constants.X_OK);
    return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'is missing' : 'is not executable';
  }
}

/**
 * Which harnesses capture for the member, at which scope. A harness with 1.4
 * capture only is named for provisioning, and a member hook whose program is
 * missing or not executable captures nothing, so it is named too.
 */
function captureChecks(root: string, mycoHome: string, packageRoot: string, required = true): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  let capturing = 0;
  for (const manifest of loadManifests()) {
    if (!manifest.registration?.hooksTarget && !manifest.registration?.memberHooksTarget) continue;
    const folders = harnessSettingsFolders(manifest, mycoHome);
    const seen = folders.map(folder => {
      const installer = new SymbiontInstaller(manifest, root, packageRoot, false, mycoHome).inSettingsFolder(folder);
      const refusal = installer.settingsFolderRefusal();
      return { folder, refusal, hooks: refusal === null ? installer.inspectMemberHooks() : null };
    });
    const capturesSomewhere = seen.some(({ hooks }) => hooks?.member);
    for (const { folder, refusal, hooks } of seen) {
      if (refusal !== null || hooks === null) {
        checks.push(row('Capture', 'warn', joinSentences(refusal!.problem, refusal!.remedy)));
        continue;
      }
      if (folder.origin !== 'default') {
        const where = `${manifest.displayName}'s settings folder ${folderWords(folder.path)} (${folderOriginWords(folder, manifest.settingsFolder?.variable)})`;
        if (!hooks.readable) checks.push(row('Capture', 'warn', `${where}: its hooks (${hooks.target}) could not be read, so whether it captures is unknown. Restore read access to this file.`));
        else if (hooks.member) {
          capturing += 1;
          checks.push({ ...row('Capture', 'not-checked', `${where} has Myco's hooks; capture execution not checked. Start a new agent session from it to check capture.`), symbiont: manifest.name });
        } else if (capturesSomewhere) {
          checks.push(row('Capture', 'warn', `${where} has no Myco hooks, so sessions run from it are not captured. Run \`myco member provision --refresh\` to set it up.`, `${manifest.displayName} sessions run from ${folderWords(folder.path)} are not captured. Run \`myco member provision --refresh\`.`));
        }
        continue;
      }
      if (!hooks.readable) {
        checks.push(row('Capture', 'warn', `${manifest.displayName}'s ${hooks.scope} hooks (${hooks.target}) could not be read, so whether it captures is unknown. Restore read access to this file.`, `${manifest.displayName}'s capture settings could not be read. Restore read access to ${hooks.target}.`));
      } else if (hooks.member) {
        const broken = [...new Set(hooks.memberCommands.map(hookExecutable).filter((p): p is string => p !== null))]
          .map((program) => ({ program, problem: programProblem(program) }))
          .filter((entry): entry is { program: string; problem: string } => entry.problem !== null);
        if (broken.length > 0) {
          const { program, problem } = broken[0];
          checks.push(row('Capture', 'warn', `${manifest.displayName}'s ${hooks.scope} hooks (${hooks.target}) run ${program}, which ${problem}, so they capture nothing. Check this executable and its access permissions.`, `${manifest.displayName} cannot capture: its Myco command ${program} ${problem}. Check this executable and its access permissions.`));
        } else {
          capturing += 1;
          checks.push({ ...row('Capture', 'not-checked', `${manifest.displayName}'s ${hooks.scope} hooks (${hooks.target}) are connected; capture execution not checked.${manifest.registration?.memberCaptureLimits ? ' ' + manifest.registration.memberCaptureLimits : ' Start a new agent session to check capture.'}`), symbiont: manifest.name });
        }
      } else if (hooks.present) {
        checks.push(row('Capture', 'warn', `${manifest.displayName}'s ${hooks.scope} hooks (${hooks.target}) are Myco's 1.4 capture, not the member's. Review capture handover with \`myco cutover --dry-run\`.`, `${manifest.displayName} still uses Myco 1.4 capture. Run \`myco cutover --dry-run\` to review the handover.`));
      }
    }
  }
  if (capturing === 0 && required) {
    checks.push(row('Capture', 'fail', 'no harness on this machine captures for the member. Review the agent setup checks in this report before starting another session.', 'No agent on this machine captures sessions. Run `myco member provision` before starting another session.'));
  }
  return checks;
}

/** Refusals recorded by hooks that exit successfully. */
export function refusedHookChecks(mycoHome: string, now: number): DoctorCheck[] {
  return REFUSED_HOOK_KINDS.flatMap((kind) => {
    let record;
    try { record = readRefusedHook(kind, mycoHome, now, { prune: false, strict: true }); }
    catch (error) { return [row('Capture', 'warn', `refused hooks unavailable: ${error instanceof Error ? error.message : String(error)}. ${DOCTOR_REFUSED_HOOK_REPAIR}`, `Capture refusals could not be checked. Review \`myco doctor --all\` and restore access to the reported file.`)]; }
    const advice = refusedHookAdvice(kind, DOCTOR_REFUSED_HOOK_REPAIR);
    return record === null ? [] : [row('Capture', 'warn', `${refusedHookWords(record)}, last ${iso(record.lastAt)}${record.lastHook ? ` (hook ${record.lastHook})` : ''}. ${advice}`, `${record.count} capture attempts could not run since ${iso(record.firstAt)}; most recent ${iso(record.lastAt)}. ${advice}`)];
  });
}

function setupRefusalWords(agent: string, error: unknown): string {
  const problem = error instanceof MemberProvisionConflictError ? error.problem : error instanceof Error ? error.message : String(error);
  const recovery = error instanceof MemberMcpConflictError ? error.localRemedy : undefined;
  return recovery === undefined
    ? joinSentences(`${agent}'s configuration could not be checked: ${problem}`, 'Review this configuration before changing global hooks or tools.')
    : joinSentences(problem, recovery);
}

/** The build and registration recorded by agent provisioning, with current wiring checked. */
export function setupChecks(mycoHome: string, version: string = getPluginVersion()): Array<DoctorCheck & { toolsDeployment?: string }> {
  return withSettingsFolderSnapshot(() => setupChecksNow(mycoHome, version));
}

function setupChecksNow(mycoHome: string, version: string): Array<DoctorCheck & { toolsDeployment?: string }> {
  const record = readProvisionRecord(mycoHome);
  let serverUrl: string | undefined;
  try { serverUrl = memberProvisionTarget(mycoHome); } catch (error) {
    if (!(error instanceof UnreadableProvisionRecordError)) throw error;
    return [row('Setup', 'warn', error.message)];
  }
  const agents = serverUrl === undefined ? [] : managedMemberHarnesses(mycoHome, serverUrl);
  if (serverUrl === undefined || (record === null && agents.length === 0)) return [row('Setup', 'warn', 'nothing records which agents Myco set up on this machine. Run `myco member provision`.')];
  const missing: string[] = [];
  const held: Array<DoctorCheck & { toolsDeployment: string }> = [];
  const heldAgents = new Set<string>();
  const issues: DoctorCheck[] = [];
  for (const manifest of loadManifests().filter((m) => agents.includes(m.name))) {
    try {
      const status = memberHarnessStatus(manifest.name, mycoHome, serverUrl);
      const behind = (status.folders ?? []).filter(entry => !entry.current && entry.folder.origin !== 'default');
      if (!status.current && status.stale === undefined && behind.length > 0 && status.folders?.[0]?.current) {
        for (const { folder, hooks, refusal } of behind) {
          issues.push(row('Setup', 'warn', refusal !== undefined ? refusal : hooks
            ? `Myco's setup of ${manifest.displayName} in ${folderWords(folder.path)} is incomplete or out of date (tools or skills). Run \`myco member provision --refresh\` to repair it.`
            : `${manifest.displayName}'s settings folder ${folderWords(folder.path)} has no Myco hooks, so sessions run from it are not captured. Run \`myco member provision --refresh\` to set it up.`));
        }
      } else if (!status.current) issues.push(row('Setup', 'warn', status.stale?.join('\n') ?? `${manifest.displayName}'s capture configuration is missing or stale. Run \`myco member provision --refresh\` to repair it.`, `${manifest.displayName}'s capture settings need attention. Run \`myco member provision --refresh\`.`));
      if (status.toolsDeployment !== undefined) {
        heldAgents.add(manifest.name);
        held.push({ ...row('Setup', status.current ? 'ok' : 'warn', harnessToolsElsewhere(manifest.displayName, os.hostname(), status.toolsDeployment)), toolsDeployment: status.toolsDeployment, toolsAgents: status.current ? [manifest.name] : [] });
      }
    } catch (error) {
      issues.push(row('Setup', 'warn', setupRefusalWords(manifest.displayName, error)));
    }
    const target = manifest.registration?.globalSkillsTarget;
    if (!target) continue;
    const absent = missingMemberSkills(mycoHome, pathInSettingsFolder(manifest, target, harnessSettingsFolders(manifest, mycoHome)[0]!));
    if (absent.length > 0) missing.push(`${manifest.displayName} (${absent.join(', ')})`);
  }
  if (missing.length > 0) issues.push(row('Setup', 'warn', `skills are missing for ${missing.join('; ')}. Run \`myco member provision --refresh\` to update them.`));
  const notes = settingsFolderNotes(agents, mycoHome, record);
  if (record !== null && record.version !== version) issues.unshift(row('Setup', 'warn', `your agents were set up by Myco ${record.version}; this is ${version}. Run \`myco member provision --refresh\` to update them.`));
  if (issues.length > 0) return [...held, ...issues, ...notes];
  if (held.length === agents.length && held.length > 0) return [...held, ...notes];
  const current = agents.filter((agent) => !heldAgents.has(agent));
  const toolsAgents = current.filter(agent => loadManifests().some(manifest => manifest.name === agent && (manifest.registration?.globalMcpTarget?.length ?? 0) > 0));
  const covered = loadManifests().filter(manifest => current.includes(manifest.name)).flatMap(manifest => {
    const folders = harnessSettingsFolders(manifest, mycoHome);
    return folders.length > 1 ? [`${manifest.displayName} in ${folders.map(folder => `${folderWords(folder.path)} (${folderOriginWords(folder, manifest.settingsFolder?.variable)})`).join(', ')}`] : [];
  });
  const configured = covered.length === 0 ? '' : ` Myco's configuration is in place for ${covered.join('; ')}; capture from each folder is not checked here.`;
  return [...held, { ...row('Setup', 'ok', `${current.length === 0 ? 'no agent' : current.join(', ')} set up by this build for ${serverUrl}.${configured}`), toolsAgents }, ...notes];
}

/**
 * What doctor says about the settings folders of the agents Myco set up, beyond whether each is current: a folder in
 * the home folder that holds an agent's markers but fails a check, a folder the person retired, a recorded folder that
 * is gone, and hooks that wait for the person's review in each folder.
 */
function settingsFolderNotes(agents: readonly string[], mycoHome: string, record: ReturnType<typeof readProvisionRecord>): DoctorCheck[] {
  return loadManifests().filter(manifest => agents.includes(manifest.name)).flatMap(manifest => {
    const name = manifest.displayName;
    const variable = manifest.settingsFolder?.variable;
    const rejected = rejectedSettingsFolders(manifest).map(({ folder, reason }) => row('Setup', 'warn',
      `${folderWords(folder)} looks like a ${name} settings folder, but ${reason}, so Myco does not set it up and sessions run from it are not captured. If it is one of your ${name} folders, run \`myco member provision ${manifest.name} ${SETTINGS_FOLDER_FLAG} ${folderWords(folder)}\`.`));
    const retired = record?.excludedSettingsFolders?.[manifest.name] ?? [];
    const excluded = retired.length === 0 ? [] : [row('Setup', 'ok',
      `Myco leaves ${name} alone in ${retired.map(folder => folderWords(folder)).join(', ')}, which you retired. To set one up again, run \`myco member provision ${manifest.name} ${SETTINGS_FOLDER_FLAG} <folder>\`.`)];
    const namedRetired = excludedVariableFolder(manifest, mycoHome);
    const variableRetired = namedRetired === null ? [] : [row('Setup', 'warn',
      `${variable} names ${folderWords(namedRetired)}, which you retired, so Myco leaves it alone and sessions run from it are not captured. To set it up again, run \`myco member provision ${manifest.name} ${SETTINGS_FOLDER_FLAG} ${folderWords(namedRetired)}\`.`)];
    const gone = missingSettingsFolders(manifest, mycoHome).map(folder => row('Setup', 'warn',
      `${name}'s settings folder ${folderWords(folder)}, set up before, no longer exists. If it moved, run \`myco member provision ${manifest.name} ${SETTINGS_FOLDER_FLAG} <its new place>\`; to stop setting it up, run \`myco member provision ${manifest.name} ${FORGET_SETTINGS_FOLDER_FLAG} ${folderWords(folder)}\`.`));
    const trust = record?.pendingTrust?.[manifest.name];
    if (manifest.registration?.memberHookTrustScope === 'folder' && manifest.registration.memberHookTrustAction) {
      return [...gone, row('Setup', trust ? 'warn' : 'ok', manifest.registration.memberHookTrustAction)];
    }
    const folders = trust === undefined ? [] : harnessSettingsFolders(manifest, mycoHome);
    const review = trust === undefined ? [] : [row('Setup', 'warn', joinSentences(
      `${name} skips Myco's hooks until you review them, in ${folders.map(folder => folderWords(folder.path)).join(', ')}`,
      `${trust.action}${folders.length > 1 && variable !== undefined ? ` in each folder: start ${name} with ${variable} set to that folder for each one other than ${folderWords(folders[0]!.path)}` : ''}`))];
    return [...rejected, ...excluded, ...variableRetired, ...gone, ...review];
  });
}

/** How a server says these are not for this caller: the operation is an administrator's, or newer than the server. */
const SIGNALS_NOT_SERVED: readonly unknown[] = ['unknown_tool', 'invalid_input'];

/** Whether anything needs the person: on the server for an administrator, on their own machines for anyone else. A server that does not tell them is not mentioned. */
async function serverSignals(deployment: DeploymentHandle): Promise<DoctorCheck[]> {
  const read = await doctorDeploymentRequest(() => deployment.call('myco_cortex', { op: 'signals' }));
  const refusal = read.ok ? (read.value as { code?: unknown } | null)?.code : read.error.code;
  if (SIGNALS_NOT_SERVED.includes(refusal)) return [];
  if (!read.ok) return [row('Server health', 'not-checked', doctorDeploymentFailure(deployment.serverUrl, read, 'what on the server needs a person'))];
  const answer = signalsContract.answer.safeParse(read.value);
  if (!answer.success) return [row('Server health', 'not-checked', `${deployment.serverUrl} answered in a form this version of Myco cannot read. Run \`myco open\` and see Health.`)];
  const { items, unavailable } = answer.data;
  const named = (kinds: readonly string[]): string => [...new Set(kinds.map(kind => SIGNAL_CHECKS[kind as SignalKind] ?? 'something newer than this version of Myco'))].join(', ');
  const needs = items.filter(item => item.standing === 'needs_person').map(item => item.kind);
  // A standing newer than this version is not known to be harmless.
  const unclear = [...unavailable, ...items.filter(item => !['needs_person', 'repairing', 'noted'].includes(item.standing))].map(({ kind }) => kind);
  const unread = unclear.length === 0 ? '' : ` Not checked: ${named(unclear)}.`;
  return [needs.length === 0
    ? row('Server health', unclear.length === 0 ? 'ok' : 'not-checked', `${unclear.length === 0 ? 'nothing needs you.' : 'not everything could be checked.'}${unread}`)
    : row('Server health', 'warn', `${count(needs.length, 'thing')} ${needs.length === 1 ? 'needs' : 'need'} you: ${named(needs)}. Run \`myco open\` and see Needs you.${unread}`)];
}

/** The Deployment and capture checks scoped to one repository. */
export async function projectReport(source: CredentialSource, deps: MemberDoctorDeps = {}): Promise<DoctorCheck[]> {
  const root = rootOf(deps);
  const mycoHome = homeOf(deps);
  const checks: DoctorCheck[] = [];

  const problem = source === 'registry' ? membershipProblem(deps) : null;
  if (problem !== null) checks.push(row('Membership', 'fail', problem));

  let authenticated = false;
  const deployment = problem === null ? await openDeployment(source, deps) : null;
  if (deployment === null && problem === null) {
    checks.push(row('Deployment', 'fail', `no member credential resolves for this project (--credential ${source}). Run \`myco login <address>\` to connect this machine.`));
  } else if (deployment !== null) {
    const tools = await doctorDeploymentRequest(() => deployment.listTools());
    authenticated = tools.ok;
    checks.push(tools.ok
      ? row('Project access', 'ok', `${deployment.serverUrl} answers, and serves this machine's credential ${count(tools.value.length, 'tool')}.`)
      : row('Project access', 'fail', doctorDeploymentFailure(deployment.serverUrl, tools, "this machine's tool list")));
    if (tools.ok) checks.push(...await serverSignals(deployment));
  }

  // Read after the Deployment was asked: its read renews a credential whose window is open.
  const after = source === 'registry' ? readRegistryEntryResult(root, mycoHome) : null;
  if (after?.status === 'present') {
    const membership = after.entry;
    const expired = membership.expiresAt !== undefined && membership.expiresAt <= (deps.now ?? Date.now)();
    checks.push(membership.refreshTerminal === true
      ? row('Credential', 'fail', `the Deployment will not renew this credential. What this machine captured waits here and is delivered after you ${rejoinHint(membership.serverUrl)}.`)
      : row('Credential', authenticated ? 'ok' : expired ? 'warn' : 'not-checked', `${membership.serverUrl}: ${authenticated ? 'authenticated' : 'authentication not checked'}; expires ${iso(membership.expiresAt)}${expired ? ' (expired)' : ''}. Start a new agent session after restoring access.`, expired && !authenticated ? `${membership.serverUrl}: local credential expiry has passed; authentication not checked. Restore the connection, then run \`myco doctor\` again.` : undefined));
  }

  const packageRoot = deps.packageRoot ?? resolvePackageRoot();
  checks.push(...captureChecks(root, mycoHome, packageRoot));
  const vaultDir = path.join(root, '.myco');
  checks.push(...checkMemberMcpResolution(vaultDir, envOf(deps), { registryRead: 'strict', folder: deps.cwd ?? process.cwd(), mycoHome }));
  return checks;
}

/** What an output no person is known to read is told of earlier copies: that there are some, and no server or project. */
const EARLIER_COPY_UNNAMED = 'An earlier move also put history on another server. Run `myco doctor` in your own terminal to see where.';
const HOME_HEALTH_TIMEOUT_MS = 1500;
export { RECENT_REFUSAL_MS } from '@myco/cli/home-observations.js';
const STALE_CREDENTIAL_MS = 7 * 24 * 60 * 60 * 1000;
const CUTOVER_RECORD = path.join('member', 'cutover.json');
const LOGOUT_DIRECTORY = path.join('member', 'logout');

/** A home with only unmoved 1.4 vaults retains the local doctor. No binary is run to classify it. */
export function useHomeDoctor(home: string): boolean {
  const memberships = listDeploymentMembershipsResult(home);
  const migration = legacyMigrationState(home);
  return migration.state !== 'unmoved' || !memberships.readable || memberships.unavailableEntries > 0
    || memberships.memberships.length > 0 || !pathIsAbsent(path.join(home, 'runner'))
    || !pathIsAbsent(path.join(home, CUTOVER_RECORD)) || !pathIsAbsent(path.join(home, LOGOUT_DIRECTORY));
}

/** Repository opt-outs and the reconnection each marker permits. */
function leftRepositoryChecks(home: string): DoctorCheck[] {
  try {
    return listLeftRepositories(home).filter(item => !('projectId' in item)).map(repository => {
      if ('error' in repository) return row('Repositories', 'warn', `${repository.error}. Inspect the marker under ${home}; run \`myco member join\` from the affected repository to reconnect.`);
      return row('Repository', 'warn',
        `${repository.root ?? `repository key ${repository.key} (path not recorded; older marker, identify the repository before reconnecting)`}: left alone${repository.serverUrl ? ` after leaving ${repository.serverUrl}` : ''}; ${repository.explicitJoinOnly ? 'capture will not automatically join it to another Myco' : 'capture is opted out until reconnected here or through Deployment settings'}. To reconnect, run \`myco member join\` from that repository.`);
    });
  } catch (error) {
    return [row('Repositories', 'warn', `left-alone repositories could not be read: ${error instanceof Error ? error.message : String(error)}. Inspect the markers, then run \`myco member join\` from any repository to reconnect`)];
  }
}

/** Local machine facts, independent of the current repository's binding. */
export async function homeReport(home: string, deps: MemberDoctorDeps = {}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = autoJoinIdentityIssues(home).map(issue => row('Repository connection', 'warn', issue.message));
  let cloudflare = false;
  try { cloudflare = peekDeploymentRecord(home) !== null; }
  catch (error) { checks.push(row('Cloudflare record', 'warn', error instanceof Error ? error.message : String(error))); }
  if (!cloudflare) {
    try { cloudflare = readSetupFile(home).answers.target === 'cloudflare'; }
    catch (error) { checks.push(row('Setup', 'warn', error instanceof Error ? error.message : String(error))); }
  }
  if (cloudflare) {
    try {
      const tool = await resolveWrangler({ mycoHome: home, runner: deps.cloudflareRunner });
      checks.push(row('Wrangler', 'ok', wranglerToolLine(tool)));
    } catch (error) { checks.push(row('Wrangler', 'warn', error instanceof Error ? error.message : String(error))); }
  }
  checks.push(...pendingImportHolds(home).map(held => row('History import', 'warn', held.message)));
  const now = (deps.now ?? Date.now)();
  let runners: ReturnType<typeof listRunnerRecords> = [];
  try { runners = listRunnerRecords(home); }
  catch (error) { checks.push(row('Runner', 'fail', `runner records could not be read: ${error instanceof Error ? error.message : String(error)}. Inspect the runner records, then run \`myco runner doctor\``)); }
  const listing = listDeploymentMembershipsResult(home);
  if (!listing.readable || listing.unavailableEntries > 0) checks.push(row('Memberships', 'fail', 'Deployment memberships could not all be read; which Mycos this machine joined is unknown. Inspect the membership files, then run `myco login <address>`.'));
  if (listing.readable && listing.unavailableEntries === 0 && listing.memberships.length === 0 && runners.length === 0) {
    checks.push(row('Memberships', 'warn', DOCTOR_SIGN_IN));
  }
  let selected;
  try { selected = readDefaultDeployment(home, { strict: true }); }
  catch (error) { checks.push(row('Default Myco', 'warn', `${error instanceof Error ? error.message : String(error)}. Inspect ${path.join(home, 'member', 'default.json')}, then run \`myco login <address> --default\`.`)); }
  const reachable = new Set<string>();
  for (const membership of listing.memberships) {
    checks.push(row('Membership', 'ok', `${membership.serverUrl}${selected?.serverUrl === deploymentUrl(membership.serverUrl) ? ' (default for new repositories)' : ''}; machine ${membership.machineId}, joined ${iso(membership.joinedAt)}.`));
    const state = membership.refreshTerminal === true ? 'refused renewal' : membership.expiresAt !== undefined && membership.expiresAt <= now ? 'expired' : membership.expiresAt === undefined ? 'expiry unknown' : 'locally unexpired';
    checks.push(row('Credential', state === 'locally unexpired' ? 'not-checked' : membership.refreshTerminal === true ? 'fail' : 'warn', `${membership.serverUrl}: ${state}; expires ${iso(membership.expiresAt)} (local record; authentication not checked)${membership.refreshTerminal === true ? ` — ${rejoinHint(membership.serverUrl)}` : ' — run `myco doctor` from a connected repository to check this credential'}.`));
    const health = await doctorDeploymentHealth(membership.serverUrl, {
      fetch: deps.fetch ?? globalThis.fetch,
      timeoutMs: Math.min(deps.requestTimeoutMs ?? HOME_HEALTH_TIMEOUT_MS, HOME_HEALTH_TIMEOUT_MS),
    });
    if (health.ok) reachable.add(deploymentUrl(membership.serverUrl));
    checks.push(row('Deployment', health.ok ? 'ok' : 'fail', health.ok
      ? `${membership.serverUrl} answers its health route.`
      : `${doctorDeploymentFailure(membership.serverUrl, health, 'its health route')}${membership.expiresAt !== undefined && membership.expiresAt <= now - STALE_CREDENTIAL_MS ? ` If this address was abandoned, run myco logout ${membership.serverUrl} --local-only to remove its local membership.` : ''}`));
  }
  if (selected) checks.push(row('Capture folders', 'info', captureFoldersWords(selected.serverUrl, home)));
  const projects = listRegistryEntriesResult(home);
  for (const conflict of projects.conflicts ?? []) checks.push(row('Repository connection', 'fail', registryConflictWords(conflict)));
  if (!projects.readable || projects.unavailableEntries > 0) checks.push(row('Repositories', 'fail', 'repository routes could not all be read; routing is unknown for those entries. Run `myco member join` from each affected repository.'));
  const leftoverRoots = [rootOf(deps), ...projects.entries.map(entry => entry.root)];
  try {
    leftoverRoots.push(...listLeftRepositories(home).flatMap(repository => 'error' in repository || !repository.root ? [] : [repository.root]));
  } catch (error) {
    checks.push(row('Repository entries', 'warn', `left repository paths unavailable: ${error instanceof Error ? error.message : String(error)}`));
  }
  for (const leftover of repositoryMycoEntries(leftoverRoots)) {
    checks.push(row('Repository entries', 'warn', leftover.kind === 'unreadable'
      ? `${leftover.root}: could not check ${leftover.file}.`
      : `${leftover.root}: ${leftover.file} — ${leftover.entry}. Myco 2.0 does not manage repository harness config; review and remove these entries by hand.`, leftover.kind === 'unreadable'
        ? `${leftover.root}: repository agent settings could not be read. Restore access to ${leftover.file}.`
        : `${leftover.root}: repository agent settings still configure Myco. Review and remove the Myco entries in ${leftover.file} by hand.`));
  }
  const unavailableRoots = new Set<string>();
  for (const entry of projects.entries) {
    if (observeRetirement(entry, home) === 'retired') continue;
    const folder = repositoryFolder(entry.root);
    if (folder !== 'present') unavailableRoots.add(entry.root);
    if (folder === 'absent') {
      checks.push(...absentRepositoryChecks(entry, home, now));
      continue;
    }
    checks.push(folder === 'present'
      ? row('Repository', 'ok', `${entry.displayRoot ?? entry.root} → ${entry.serverUrl} / ${entry.projectId}.`)
      : row('Repository', 'warn', `${entry.displayRoot ?? entry.root}: could not check the repository folder. Check that this machine can access it.`));
    const facts = observeProjectCapture(entry, home, now);
    checks.push(row('Capture backlog', facts.spool.readable && facts.spool.unacknowledgedTotal !== null ? facts.spool.unacknowledgedTotal === 0 ? 'ok' : 'info' : 'warn',
      `${entry.root}: ${facts.spool.readable ? `${facts.spool.unacknowledgedTotal ?? 'unknown'} event(s) waiting to deliver` : 'spool unreadable'}; last delivery ${iso(facts.spool.lastDeliveryAt)}.${facts.spool.readable && facts.spool.unacknowledgedTotal === 0 ? '' : ' Run `myco member drain` from that repository.'}`));
    // A named hold is said once, with the capture it keeps waiting.
    if (!facts.latchReadable || (facts.latch !== null && facts.latch.hold === undefined)) checks.push(row('Capture', 'warn', `${entry.root}: ${facts.latchReadable ? `delivery held off since ${iso(facts.latch?.since)}; next probe ${iso(facts.latch?.nextProbeAt)}` : 'offline latch unreadable'}. Run \`myco member drain\` from that repository.`));
    const refusals = facts.refusalHistory;
    if (!refusals.readable || refusals.total > 0 || refusals.unreadableLines > 0) {
      checks.push(row('Refusals', !refusals.readable || refusals.recent > 0 || refusals.unreadableLines > 0 ? 'warn' : 'ok',
        `${entry.root}: ${refusals.readable ? `${refusals.total} refused events; newest ${iso(refusals.latest)}; ${refusals.recent} in the last 7 days; ${refusals.unreadableLines} unreadable log lines` : 'refusal log unreadable'}. Run myco logs from that repository.`));
    }
  }
  checks.push(...retiredCaptureChecks(home), ...captureHealthChecks(home, projects.entries, now, reachable, { unavailableRoots }), ...waitingMemberChecks(home, now));
  checks.push(checkInstallation(home), checkAutomaticUpdate(home));
  checks.push(...leftRepositoryChecks(home), ...refusedHookChecks(home, now));
  if (listing.memberships.length > 0) checks.push(...setupChecks(home));
  if (readRegistryEntryResult(rootOf(deps), home).status === 'missing') checks.push(...captureChecks(rootOf(deps), home, deps.packageRoot ?? resolvePackageRoot(), listing.memberships.length > 0));
  const worker = { ...deps.worker, mycoHome: home };
  try { checks.push(...await checkWorkerServices(path.join(rootOf(deps), '.myco'), worker)); }
  catch (error) { checks.push(row('Worker service', 'warn', `service state unavailable: ${error instanceof Error ? error.message : String(error)}. Run \`myco runner doctor\``)); }
  for (const record of runners) {
    checks.push(row('Runner', isLiveRunner(record) ? 'ok' : 'warn', `${record.serverUrl}: ${isLiveRunner(record) ? `registered ${record.name} (${record.runnerId})` : `registration pending; run \`myco runner register ${record.serverUrl}\``}; last contact ${iso(record.lastContactAt)}.`));
    try {
      const { state, words } = observeRunnerService(record.serverUrl, worker);
      checks.push(row('Runner service', state.running ? 'ok' : 'warn', `${record.serverUrl}: ${words}${state.detail ? ` (${state.detail})` : ''}.${state.running || state.unread ? '' : ` Run \`myco runner install --server ${record.serverUrl}\`.`}`));
    } catch (error) {
      checks.push(row('Runner service', 'warn', `${record.serverUrl}: unavailable: ${error instanceof Error ? error.message : String(error)}. Run \`myco runner doctor --server ${record.serverUrl}\``));
    }
    checks.push(row('Runner offer', record.lastOffer ? 'ok' : 'not-checked', `${record.serverUrl}: ${record.lastOffer ? `offered ${record.lastOffer.offered.join(', ') || 'none'}; withheld ${record.lastOffer.withheld.join(', ') || 'none'}; observed ${iso(record.lastOffer.observedAt)}` : 'unknown (no acknowledged service offer); run `myco runner status` after starting the runner'}.`));
    if (isLiveRunner(record) && record.lastOffer?.offered.length === 0) checks.push(row(NO_AGENT_HERE, 'info', `${record.serverUrl}: its runner found no coding agent ready to use on this machine at its last check. Run \`myco runner doctor --server ${record.serverUrl}\` to see why. It can still work with a login kept in Settings → Agents.`));
  }
  const migration = legacyMigrationState(home);
  const earlier = await leftBehindLines(home, deps);
  checks.push(...earlier.map(({ line }) => row(EARLIER_SERVER, 'info', line)));
  try {
    const copies = observeLegacyStrayHistory(home, { told: earlier });
    checks.push(...(copies.length === 0 || personReads(deps) ? copies : [EARLIER_COPY_UNNAMED]).map(line => row('Migration', 'info', line)));
  }
  catch (error) { checks.push(row('Migration', 'warn', `Earlier moves could not be checked: ${error instanceof Error ? error.message : String(error)}`)); }
  if (migration.state === 'unavailable') {
    checks.push(row('Myco 1.4', 'fail', `migration state unavailable: ${migration.detail}. Inspect ${migration.file}, then run \`myco cutover --dry-run\`.`));
  } else if (migration.state === 'needs-destination') {
    checks.push(row('Migration', 'warn', migration.legacyOwnsCapture
      ? 'an earlier cutover recorded backups, but Myco 1.4 services or agent registrations still own capture; run `myco cutover --dry-run` to confirm destinations and handover.'
      : 'moved by an earlier version; run `myco cutover --dry-run` to confirm where each project went.'));
  } else if (migration.state === 'handover-pending') {
    checks.push(row('Migration', 'warn', `${migration.legacyOwnsCapture ? 'Myco 1.4 services or agent registrations still own capture' : 'history destinations are recorded, but handover has not been confirmed'}; run \`myco cutover --dry-run\`, then \`myco cutover\`.`));
  } else if (migration.state === 'partial') {
    checks.push(row('Migration', 'warn', 'some project history or transcripts still need to finish; run `myco cutover --dry-run`, then `myco cutover` for history or `myco cutover --import-transcripts` for a failed transcript pass.'));
  } else if (migration.state === 'unmoved' || migration.state === 'changed') {
    const homes = [...new Set([home, defaultMycoHome()].map(directory => path.resolve(directory)))];
    const vaults = [...new Set(homes.flatMap(directory => legacyVaultFiles(directory)))];
    checks.push(row('Myco 1.4', 'warn', migration.state === 'changed' ? migration.warning
      : `migration pending; retained vault files: ${vaults.join(', ')}. Next: \`myco cutover --dry-run\`.`));
  } else if (migration.state === 'moved') {
    checks.push(row('Migration', 'ok', migration.transcriptsNotImported
      ? `history is complete at its recorded destinations. ${LEGACY_TRANSCRIPTS_NOT_IMPORTED}`
      : 'history and transcripts are complete at their recorded destinations.'));
  } else {
    checks.push(row('Migration', 'ok', 'no retained Myco 1.4 capture state.'));
  }
  return checks;
}

/** Print home facts and, when a credential resolves here, the repository checks. */
export async function run(args: readonly string[], source: CredentialSource, deps: MemberDoctorDeps = {}): Promise<boolean> {
  const out = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const flags = withoutCredentialFlag(args);
  const unknown = flags.filter(flag => flag !== '--all');
  if (unknown.length > 0) { err(`${USAGE}\nmyco doctor: unknown option ${unknown[0]}`); return false; }
  const notice = readUpdateNotice(homeOf(deps), getPluginVersion());
  const binding = readRegistryEntryResult(rootOf(deps), homeOf(deps));
  const projectChecks = source === 'env' || binding.status !== 'missing' ? await projectReport(source, deps) : [];
  const homeChecks = await homeReport(homeOf(deps), deps);
  const checkedCredential = projectChecks.some(check => check.name === 'Credential');
  const checks = [
    ...homeChecks.filter(check => !(checkedCredential && binding.status === 'present' && check.name === 'Credential' && check.detail.startsWith(binding.entry.serverUrl + ':'))),
    ...projectChecks,
  ];

  for (const line of doctorOutput(checks, { all: flags.includes('--all'), servers: signedInServerLines(homeOf(deps), (deps.now ?? Date.now)(), deps) })) out(line);
  if (notice !== null) out(notice);
  return !checks.some(check => check.status === 'fail');
}
