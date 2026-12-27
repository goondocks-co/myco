import { LEGACY_CUTOVER_SCOPE, machineSettingsLocation } from '@goondocks/myco-shared/setup-guidance';
import { legacyConfirmationHint, legacyMovedNotice } from './legacy-capture.js';
/**
 * `myco cutover` — move retained 1.4 projects to their routed Deployments.
 *
 * A dry run confirms earlier moves and prints the plan without importing or changing agent settings.
 * Step 0 checks handover ownership before any settings or data changes. It refuses when another installation holds anything the run would
 * take: the `symbiont-config` claim in any home's claims folder, the machine
 * pin, a Myco hook, plugin or MCP entry at any place 1.4.8 registered one
 * (`LEGACY_REGISTRATIONS`), or the MCP entry a 2.0 agent would get, judged
 * against the Deployment's own URL. It also refuses a `myco daemon` unit it
 * cannot attribute to a home, a boot-scope 1.4 unit, and a vault whose every
 * session was captured under another machine id. It then asks each server about
 * the projects whose history goes there, and stops on every answer but "held"
 * and "missing". An administrator's run creates the missing ones, under their
 * 1.4 ids, before anything on this machine changes.
 *
 * Then, in order, each step safe to run again:
 *
 *   1. back up every agent settings file it changes, into one folder of the
 *      2.0 home (`member/cutover-backup.ts`), never beside the file;
 *   2. connect every folder a 1.4 project names, in this home's registry;
 *   3. provision the agents 2.0 captures, replacing their 1.4 registrations
 *      in place;
 *   4. remove every other 1.4 registration, including those of agents 2.0
 *      does not capture, and check that none is left;
 *   5. point the `symbiont-config` claim of every 1.4 home at the 2.0 home,
 *      so a 1.4 daemon that comes back leaves the agents alone, and pin the
 *      machine to the 2.0 home;
 *   6. stop and remove the 1.4 daemon units, found by reading the unit files,
 *      and ask each 1.4 home's own running daemon to exit;
 *   7. copy every 1.4 vault and verify the copy;
 *   8. import from the copies (`myco import --legacy`), then optionally import
 *      the agents' transcripts with --import-transcripts;
 *   9. cache the settings the Deployment holds for this machine, and name the
 *      plan folders 1.4 watched, which are set on the dashboard, never carried.
 *
 * Every run reads the vaults afresh: a copy is reused only while it holds the
 * very rows the vault holds now. What was imported is the Deployment's record,
 * not this machine's; a write the Deployment refuses fails the run.
 *
 * Nothing 1.4 wrote as data is deleted or rewritten: the vaults stay where
 * they are, and the import reads the copies.
 */
import { withImportInterrupt, stoppedByLine } from './import.js';
import { parse as parseYaml } from 'yaml';
import { seedMachineSettings } from '../member/machine-settings.js';
import fs from 'node:fs';
import path from 'node:path';
import { isSafeProjectRoot } from '../project-root.js';
import { writeTrustedProjectPin, preflightProjectPinWrite } from '../paths/pin-trust.js';
import { defaultMycoHome, readHomePin, resolveHomeDir, resolveMycoHomeWithSource, RUNTIME_HOME_FILENAME, resolveMachineIdPath, type ResolvedMycoHome } from '../paths/home.js';
import { claimSubsystem, readClaim, resolveClaimsHome, SYMBIONT_CONFIG_SUBSYSTEM } from '../member/subsystem-claim.js';
import { IMPORT_PACE_PER_MINUTE, importUntilSettled, type ImportReport } from '../member/import.js';
import { legacyDeletedSessionIds, readLegacyVault, legacyProjectImportComplete, legacyProjectRoots, legacySessionSplit, runLegacyImport, LEGACY_MAX_PER_AGENT, LEGACY_WINDOW_DAYS, type LegacyImportReport } from '../member/legacy-import.js';
import { legacyVaultFiles } from '../member/home-role.js';
import { backupVault, copyProblem, readVaultContent, type TableCounts } from '../member/legacy-backup.js';
import { identifyLegacyExecutable } from './cutover-executable.js';
import { CutoverBackup, cutoverBackupDir, earlierCopyHolds, MANIFEST_FILE, RESTORE_FILE } from '../member/cutover-backup.js';
import { deploymentKeyFor, deploymentUrl, listRegistryEntries, readDeploymentMembership, readRegistryEntryResult, readRegistryEntry, registryEntryPath, withRegistryLock, writeRegistryEntry, REGISTRY_VERSION } from '../member/registry.js';
import { ensureMemberDir, ensurePrivateFile, memberRoot } from '../member/store.js';
import type { FetchLike } from '../member/transport.js';

import { parseDirectoryMapping, canonicalPath, type DirectoryMapping } from '../symbionts/transcript-attribution.js';
import { stopHomeDaemon, type DaemonStop } from '@myco/member/legacy-daemon-stop.js';
import { attributeLegacyUnits, stopUnit, unitDirectories } from '@myco/member/legacy-units.js';
import type { SchtasksRunner } from '@myco/member/legacy-service/windows.js';
import type { LaunchctlRunner } from '@myco/member/legacy-service/launchd.js';
import { detectMachineInstalledSymbionts, loadManifests } from '../symbionts/detect.js';
import { removeLegacyRegistrations, rewriteKeepingMode, scanLegacyRegistrations, type LegacyFinding } from '../symbionts/legacy-registrations.js';
import { staleRegistrationWords, staleRegistrationSurface } from '@myco/member/legacy-registration-files.js';
import { pinMachineHome, previewGlobalProvision, provisionGlobally, type ProvisionOutcome } from './member.js';
import { legacyPolicySummary, legacyReportLines, reportLines, STOPPED_WORDS, transcriptImportComplete } from './import.js';
import { resolveManagedBinaryPath } from '../symbionts/installer.js';
import { completedLegacyVault, readCutoverState, writeCutoverState as writeState } from '@myco/member/legacy-migration.js';
import { observeLegacyMigration } from '@myco/member/legacy-confirmation.js';
export { observeLegacyMigration, legacyConfirmationObserver } from '@myco/member/legacy-confirmation.js';
import { legacyProjectNames, legacyRealpath, legacyVaultStamp } from '@myco/member/legacy-sources.js';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { count } from '@goondocks/myco-shared/count-words';
import { commandLine } from '@goondocks/myco-shared/shell-command';
import { legacyStrayHistoryLines, dismissLegacyEarlierCopies } from '@myco/member/legacy-strays.js';
import type { EndedConnection } from '@myco/member/left-behind.js';
import { dismissLeftBehind, personReads, replacedLines } from './left-behind.js';
import { planLegacyProjects, repositoryPresent, type LegacyDestination } from '@myco/member/legacy-placement.js';
import { cutoverAbsentFolder, cutoverForeignBinding, cutoverWillCreate } from '@goondocks/myco-shared/setup-guidance';
import { folderTranscriptDiscovery } from '../symbionts/settings-folders.js';
import { checkCutoverDestinations, createMissingProjects, heldDestinationEnd, type MissingProject } from './cutover-destinations.js';

export const CUTOVER_HELP = `Usage: myco cutover [options]

Move this machine from Myco 1.4 to its projects' routed Deployments
(\`myco login\` first). It first reads everything and stops, changing nothing,
if another installation holds anything it would take, or a server does not
answer. It creates the projects a server does not hold yet, which takes an
administrator of that server. Then it backs up each
agent settings file it changes, connects every folder a 1.4 project names,
points the agents 2.0 captures at 2.0, removes 1.4 from every other agent,
hands the agents' settings to 2.0, stops the 1.4 service, copies each 1.4
vault and checks the copy, and brings the vaults' history to the Deployment.
Importing earlier agent transcripts is optional; use --import-transcripts.
The 1.4 vaults are left where they are; no data is deleted. Safe to run again: it finishes what an earlier run left.

Options:
  --legacy-home <dir>  A Myco 1.4 home to cut over (default: ~/.myco, and this
                       home when it holds 1.4 vaults); repeat for several
  --import-transcripts Import earlier agent transcripts (optional)
  --map <dir>=<root>   Import transcripts recorded in <dir> (or, with a
                       trailing *, in every sibling directory named like it)
                       into the project connected at <root>; repeat for several.
                       Requires --import-transcripts
  --route <id>=<url>   Route one 1.4 project to a signed-in Deployment; repeat
  --skip <id>          Skip one 1.4 project's history; keep its spool; repeat
  --server <url>       Fallback for projects with no repository binding
  --dismiss-earlier-copies
                       Stop reporting the earlier copies, and the servers your
                       repositories sent to before, currently recorded;
                       no Deployment is contacted and no history is deleted
  --dry-run            Report what each step would do, and do nothing
  --help               Show this message
`;

interface Parsed {
  error?: string;
  help?: true;
  dismissEarlierCopies?: true;
  importTranscripts?: boolean;
  legacyHomes: string[];
  mappings: DirectoryMapping[];
  serverUrl?: string;
  dryRun: boolean;
  routes: Map<string, string>;
  skips: Set<string>;
}

export function parseArgs(args: readonly string[]): Parsed {
  const parsed: Parsed = { legacyHomes: [], mappings: [], dryRun: false, routes: new Map(), skips: new Set() };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const value = args[i + 1];
    switch (arg) {
      case '--help': case '-h':
        return { ...parsed, help: true };
      case '--dismiss-earlier-copies':
        parsed.dismissEarlierCopies = true;
        break;
      case '--import-transcripts':
        parsed.importTranscripts = true;
        break;
      case '--dry-run':
        parsed.dryRun = true;
        break;
      case '--legacy-home': case '--server':
        if (value === undefined || value.startsWith('--')) return { ...parsed, error: `${arg} needs a value` };
        if (arg === '--legacy-home') parsed.legacyHomes.push(path.resolve(value)); else parsed.serverUrl = value;
        i += 1;
        break;
      case '--skip':
        if (!value || value.startsWith('--')) return { ...parsed, error: '--skip needs a project id' };
        parsed.skips.add(value); i += 1; break;
      case '--route': {
        const split = value?.indexOf('=') ?? -1;
        if (split < 1 || !value?.slice(split + 1)) return { ...parsed, error: '--route needs <projectId>=<url>' };
        const id = value.slice(0, split);
        const url = deploymentUrl(value.slice(split + 1));
        if (parsed.routes.has(id) && parsed.routes.get(id) !== url) return { ...parsed, error: `${id} has conflicting --route values` };
        parsed.routes.set(id, url); i += 1; break;
      }
      case '--map': {
        const mapping = value === undefined ? null : parseDirectoryMapping(value);
        if (mapping === null) return { ...parsed, error: `${arg} needs <dir>=<root>, both absolute` };
        parsed.mappings.push(mapping);
        i += 1;
        break;
      }
      default:
        return { ...parsed, error: `unknown option ${arg}` };
    }
  }
  if (parsed.dismissEarlierCopies && (parsed.importTranscripts || parsed.dryRun || parsed.routes.size > 0 || parsed.skips.size > 0 || parsed.serverUrl !== undefined || parsed.mappings.length > 0)) return { ...parsed, error: '--dismiss-earlier-copies accepts only --legacy-home alongside it' };
  if (parsed.mappings.length > 0 && !parsed.importTranscripts) return { ...parsed, error: '--map requires --import-transcripts; no transcripts were imported. Add --import-transcripts to the same command.' };
  return parsed;
}

export interface CutoverDeps {
  /** Whether a person reads the output; by default, whether it is a terminal no agent's session is known to have opened. */
  terminal?: boolean;
  signal?: AbortSignal;
  fetch?: FetchLike;
  now?: () => number;
  mycoHome?: string;
  machineId?: string;
  env?: NodeJS.ProcessEnv;
  sleep?: (ms: number) => Promise<void>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** The agents provisioned; the detected ones by default. */
  agents?: () => string[];
  /** How a 1.4 home's running daemon is asked to exit; `stopHomeDaemon` by default. */
  stopDaemon?: (home: string) => Promise<DaemonStop>;
  /** launchctl, for a caller observing how units are stopped; the real one by default. */
  launchctl?: LaunchctlRunner;
  /** Task Scheduler runner for attributed Windows launcher removal. */
  schtasks?: SchtasksRunner;
  platform?: NodeJS.Platform;
  /** The unit folders read for 1.4 daemon units; the platform's user and boot folders by default. */
  unitDirs?: Array<{ dir: string; scope: 'user' | 'boot' }>;
  /** Every change the run plans, dry run or not: each file or entry it changes. */
  onPlan?: (outcomes: string[]) => void;
  /** Each planned change as the run makes it. */
  onAction?: (outcome: string) => void;
  /** Completed durable boundaries, including receipts and actions with no outcome. */
  onCheckpoint?: (boundary: string) => void;
  /** Guided setup records the source observed after each stop, before any import. */
  onStoppedSource?: (plan: CutoverPlan) => Promise<void>;
  /** How one agent is provisioned globally; `provisionGlobally` by default. */
  provision?: typeof provisionGlobally;
  packageRoot?: string;
  /** Requests a minute the imports stay under. */
  pace?: number;
}

/** The 1.4 homes a run cuts over: those named, else the default home and this one, where each holds a vault. */
export function legacyHomesFor(named: readonly string[], mycoHome: string, homeDir?: string): string[] {
  const candidates = named.length > 0 ? named : [defaultMycoHome(homeDir), mycoHome];
  return [...new Set(candidates.map((h) => path.resolve(h)))].filter((home) => named.length > 0 || legacyVaultFiles(home).length > 0);
}

/** Where the copy of a vault goes: under its home's `backups/`, beside `groves/` and never inside it. */
const copyPathFor = (home: string, vault: string, stamp: string): string =>
  path.join(home, 'backups', `cutover-${stamp}`, path.relative(path.join(home, 'groves'), vault));

/** Why this home is the one a run uses, in words. */
function chosenBy(resolved: ResolvedMycoHome | null): string {
  if (resolved === null) return '';
  switch (resolved.source) {
    case 'env': return ' (named by MYCO_HOME)';
    case 'machine-pin': return ` (chosen by the machine pin ${resolved.pinPath})`;
    case 'project-pin': return ` (chosen by the pin ${resolved.pinPath})`;
    case 'default': return '';
  }
}

/** What connecting one 1.4 project's folder comes to. */
type Binding =
  | { kind: 'absent'; projectId: string; root: string | null }
  | { kind: 'elsewhere'; projectId: string; root: string; boundTo: string }
  | { kind: 'connected' | 'connect'; projectId: string; root: string };

function bindingFor(project: { projectId: string; root: string | null }, mycoHome: string, serverUrl: string): Binding {
  const { projectId, root } = project;
  if (!repositoryPresent(root)) return { kind: 'absent', projectId, root };
  const result = readRegistryEntryResult(root, mycoHome);
  if (result.status === 'unavailable') throw new Error(`the binding at ${root} is unreadable; restore it before cutover`);
  const existing = result.status === 'present' ? result.entry : null;
  if (existing !== null && existing.projectId !== projectId) return { kind: 'elsewhere', projectId, root, boundTo: existing.projectId };
  return existing !== null && deploymentUrl(existing.serverUrl) === deploymentUrl(serverUrl) ? { kind: 'connected', projectId, root } : { kind: 'connect', projectId, root };
}

/** One change the cutover makes, planned before any is made. */
interface Action {
  /** What a dry run says it would do. */
  would: string;
  /** The outcomes it plans, each a file or entry it changes; a real run reports each one it made. */
  outcomes: string[];
  /** Do it; answer what it says and the planned outcomes it made. */
  run: () => Promise<{ lines: string[]; made: string[] }>;
}

/** The home a foreign registration names, for a `--legacy-home` suggestion. */
function homeNamedBy(subject: string): string | null {
  const home = /MYCO_HOME["=:\s]+"?([^"\s,}]+)/.exec(subject)?.[1] ?? /([^\s"']+)\/bin\/myco(?:\.exe)?\b/.exec(subject)?.[1];
  return home ?? null;
}

const suggestion = (subject: string): string => {
  const home = homeNamedBy(subject);
  return home === null ? '' : ` If ${home} is a Myco 1.4 home to cut over too, add \`--legacy-home ${home}\`.`;
};

/** A copy of `file` in this run's backup folder, unless an earlier cutover's copy already holds these bytes. */
function backupAction(file: string, backup: CutoverBackup, mycoHome: string): Action | null {
  if (earlierCopyHolds(mycoHome, file)) return null;
  return {
    would: `would back up ${file} to ${backup.pathFor(file)}, and keep the copy if the cutover changes the file`,
    outcomes: [],
    run: async () => { backup.take(file); return { lines: [], made: [] }; },
  };
}

/** The outcome a 1.4 registration's removal is known by. */
const removalOutcome = (f: LegacyFinding): string => `remove ${f.file} :: ${f.location.kind} :: ${(f.serversPath ?? []).join('/')} :: ${f.subject}`;

export interface CutoverOptions {
  importTranscripts?: boolean;
  routes?: ReadonlyMap<string, string>;
  skips?: ReadonlySet<string>;
  legacyHomes?: readonly string[];
  serverUrl?: string;
  mappings?: DirectoryMapping[];
  dryRun?: boolean;
  /** Guided consent pins source contents at the lease and identity after stopping 1.4. */
  requireSourceMatch?: boolean;
  homeDir?: string;
}
export interface CutoverPlan {
  home: string;
  selection?: ResolvedMycoHome;
  options: CutoverOptions;
  vaults: { home: string; vault: string; digest: string; counts: TableCounts; stamp: ReturnType<typeof legacyVaultStamp> }[];
  projects: { projectId: string; root: string | null; vault: string; counts: ReturnType<typeof legacyProjectRoots>[number]['counts']; destination: LegacyDestination; fallback?: 'server' | 'default' }[];
  strayHistory: string[];
  blockers: string[];
  plannedAt: number;
  machineId: string | null;
  agents: string[];
  handover: { step: number; title: string; actions: { would: string; outcomes: string[] }[] }[];
  copies: { vault: string; copy: string; reused: boolean }[];
  /** The Projects a preview said it would create. A run that finds another one missing stops for a new preview. */
  creations?: MissingProject[];
}
export interface CutoverResult { ok: boolean }

const preparedCutovers = new WeakMap<CutoverPlan, ReturnType<typeof prepareCutover>>();

/** Stable source and destination identity, independent of remaining handover actions. */
export function cutoverSourcePlan(plan: CutoverPlan, includeDigests = true) {
  return {
    home: plan.home,
    agents: [...plan.agents].sort(),
    vaults: plan.vaults.map(({ vault, digest }) => ({ vault, ...(includeDigests ? { digest } : {}) })).sort((a, b) => a.vault.localeCompare(b.vault)),
    destinations: plan.projects.map(({ vault, projectId, root, destination }) => ({ vault, projectId, root, ...destination,
      ...(destination.kind === 'moved' ? { kind: 'destination' } : {}),
    })).sort((a, b) => `${a.vault}:${a.projectId}:${a.root}`.localeCompare(`${b.vault}:${b.projectId}:${b.root}`)),
  };
}

/** Read the stopped-source reconciliation recorded by cutover. */
export function cutoverReconciliation(home: string) {
  const state = readCutoverState(home);
  return state.pendingSource ?? state.handover?.reconciliation;
}

/** The command with the options it was given, quoted for this machine's shell, so that a pasted line makes the same move. */
function cutoverCommand(options: CutoverOptions): string {
  const given = [
    ...(options.legacyHomes ?? []).flatMap(home => ['--legacy-home', home]),
    ...[...(options.routes ?? [])].flatMap(([id, url]) => ['--route', `${id}=${url}`]),
    ...[...(options.skips ?? [])].flatMap(id => ['--skip', id]),
    ...(options.serverUrl === undefined ? [] : ['--server', options.serverUrl]),
    ...(options.importTranscripts ? ['--import-transcripts'] : []),
    ...(options.mappings ?? []).flatMap(({ from, to }) => ['--map', `${from}=${to}`]),
    ...(options.dryRun ? ['--dry-run'] : []),
  ];
  try { return commandLine(['myco', 'cutover', ...given], process.platform === 'win32' ? 'cmd' : 'posix'); }
  // A value the shell cannot take in one pasted line is the person's to type again.
  catch { return 'the same myco cutover command, with the same options,'; }
}
/** What to run again after a stop. Setup keeps its routes and skips in its own answers. */
const retryCutover = (plan: CutoverPlan) => plan.options.requireSourceMatch ? 'myco setup --cutover' : cutoverCommand(plan.options);
const nothingChanged = (plan: CutoverPlan) => `   Nothing was changed. Once this is settled, run ${retryCutover(plan)} again, adding any option named above.`;
/** The optional transcript import, for the projects and destinations this move was given. */
const transcriptCommand = (plan: CutoverPlan) => cutoverCommand({ ...plan.options, importTranscripts: true });

/** Resolve every project's destination before any handover or upload. */
export function planCutover(home: string, options: CutoverOptions = {}, deps: CutoverDeps = {}, plannedAt = (deps.now ?? Date.now)()): CutoverPlan {
  home = path.resolve(home);
  const blockers: string[] = [];
  const state = readCutoverState(home);
  const legacyHomes = legacyHomesFor(options.legacyHomes ?? [], home, options.homeDir);
  const vaults = legacyHomes.flatMap((h) => legacyVaultFiles(h).map((file) => {
    const vault = legacyRealpath(file);
    return { home: h, vault, ...readVaultContent(vault), stamp: legacyVaultStamp(vault) };
  }));
  const { projects, fallback, blockers: placementBlockers, issues } = planLegacyProjects(home, vaults, options, state);
  blockers.push(...placementBlockers);
  const destinations = new Set(projects.flatMap((p) => p.destination.kind === 'destination' ? [p.destination.serverUrl] : []));
  if (projects.length === 0 && typeof fallback === 'string') blockers.push(fallback);
  let machineId = deps.machineId ?? null;
  if (machineId === null && destinations.size > 0) {
    try { machineId = fs.readFileSync(resolveMachineIdPath(home), 'utf8').trim() || null; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (machineId === null) blockers.push('this home has no machine identity; run myco login before cutover');
  }
  const plan: CutoverPlan = { home, options, vaults, projects, strayHistory: legacyStrayHistoryLines(home, projects.filter(project => !issues.some(issue => issue.projectId === project.projectId)), state), blockers, plannedAt, machineId, agents: [], handover: [], copies: [] };
  if (blockers.length === 0) {
    const prepared = prepareCutover(plan, deps);
    plan.blockers.push(...prepared.blockers);
    plan.agents = prepared.agents;
    plan.handover = prepared.handover;
    plan.copies = prepared.copies;
    preparedCutovers.set(plan, prepared);
  }
  return plan;
}

/** Hold one lease across the confirmed plan, handover and every destination. */
export async function runCutover(plan: CutoverPlan, deps: CutoverDeps = {}): Promise<CutoverResult> {
  const err = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  if (plan.blockers.length > 0) {
    for (const blocker of plan.blockers) err(`myco cutover: ${blocker}`);
    err(nothingChanged(plan));
    return { ok: false };
  }
  let release: (() => void) | undefined;
  try {
    if (!plan.options.dryRun) {
      ensureMemberDir(memberRoot(plan.home), plan.home);
      const lockFile = path.join(memberRoot(plan.home), 'cutover.lock');
      ensurePrivateFile(lockFile);
      const lease = LifecycleLock.acquire(lockFile);
      if (!lease.acquired) { err(`myco cutover: another cutover is running; wait for it to finish, then run ${retryCutover(plan)} again`); return { ok: false }; }
      release = () => lease.lock.release();
    }
    const fresh = planCutover(plan.home, plan.options, deps, plan.plannedAt);
    const identity = (p: CutoverPlan) => JSON.stringify({
      ...(plan.options.requireSourceMatch ? { source: cutoverSourcePlan(p) } : {}),
      projects: p.projects.map(({ projectId, root, vault, destination }) => ({ projectId, root, vault, destination })),
      machineId: p.machineId,
      handover: p.handover.map(({ step, actions }) => ({ step, outcomes: actions.flatMap(action => action.outcomes) })),
    });
    if (fresh.blockers.length > 0 || identity(fresh) !== identity(plan)) { err(`myco cutover: the vaults, routes or handover actions changed after the preview; run ${retryCutover(plan)} again`); return { ok: false }; }
    fresh.selection = plan.selection;
    fresh.creations = plan.creations;
    return { ok: await preparedCutovers.get(fresh)!.execute() };
  } catch (error) { err(`myco cutover: ${error instanceof Error ? error.message : String(error)}`); return { ok: false }; }
  finally { release?.(); }
}

export async function run(args: readonly string[], deps: CutoverDeps = {}): Promise<boolean> {
  const parsed = parseArgs(args);
  const err = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  if (parsed.error !== undefined) { err(`myco cutover: ${parsed.error}`); return false; }
  if (parsed.help) { (deps.stdout ?? ((line) => process.stdout.write(`${line}\n`)))(CUTOVER_HELP.trimEnd()); return true; }
  try {
    const env = deps.env ?? process.env;
    const homeDir = env.HOME || resolveHomeDir();
    const home = deps.mycoHome ?? resolveMycoHomeWithSource({ env, homeDir }).home;
    if (parsed.dismissEarlierCopies) {
      const out = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
      const left = dismissLeftBehind(home);
      const named = personReads(deps);
      const say = (lines: string[], unnamed: string) => { for (const line of named || lines.length === 0 ? lines : [unnamed]) out(line); };
      say([...new Set(left.map(one => one.root))].map(root => `Dismissed what ${root} left on the server it sent to before.`), 'Dismissed what repositories here left on servers they sent to before.');
      const lines = dismissLegacyEarlierCopies(home, { homeDir, told: left, ...(parsed.legacyHomes.length > 0 ? { homes: parsed.legacyHomes } : {}) });
      say(lines, 'Dismissed the copies of history that earlier moves put on other servers.');
      if (lines.length + left.length === 0) out('No earlier copies need dismissing.');
      return true;
    }
    await observeLegacyMigration(home, { fetch: deps.fetch, now: deps.now, homeDir, ...(parsed.legacyHomes.length > 0 ? { homes: parsed.legacyHomes } : {}) });
    const plan = planCutover(home, { ...parsed, homeDir }, deps);
    if (deps.mycoHome === undefined) plan.selection = resolveMycoHomeWithSource({ env, homeDir });
    return (await runCutover(plan, deps)).ok;
  } catch (error) { err(`myco cutover: ${error instanceof Error ? error.message : String(error)}`); return false; }
}

/** Build the handover once for preview and execution. */
function prepareCutover(cutover: CutoverPlan, deps: CutoverDeps) {
  const preview: string[] = [];
  const out = (line: string) => { preview.push(line); };
  const parsed = { legacyHomes: [...(cutover.options.legacyHomes ?? [])], mappings: cutover.options.mappings ?? [], dryRun: cutover.options.dryRun ?? false };
  const env = deps.env ?? process.env;
  const homeDir = cutover.options.homeDir ?? (env.HOME && env.HOME.length > 0 ? env.HOME : resolveHomeDir());
  const platform = deps.platform ?? process.platform;
  const mycoHome = cutover.home;
  const now = deps.now ?? Date.now;
  const machineId = cutover.machineId ?? '';
  const projectNames = legacyProjectNames(cutover.projects);
  const dry = parsed.dryRun;
  const step = (n: number, title: string) => out(`${n}. ${title}${dry ? ' (dry run)' : ''}`);

  const primary = cutover.projects.find(project => project.destination.kind === 'destination' || project.destination.kind === 'moved')?.destination;
  const serverUrl = primary !== undefined && 'serverUrl' in primary ? primary.serverUrl : '(all projects skipped)';
  const legacyHomes = legacyHomesFor(parsed.legacyHomes, mycoHome, homeDir);
  const vaults = cutover.vaults;

  // Ownership is checked before any handover or import.
  step(0, 'Check that nothing it would take over belongs to another installation');
  const blockers: string[] = [];
  if (legacyHomes.length === 0) blockers.push('no Myco 1.4 vault found; name a 1.4 home with --legacy-home');
  const isLegacyOrThis = (home: string) => canonicalPath(home) === canonicalPath(mycoHome) || legacyHomes.some((h) => canonicalPath(h) === canonicalPath(home));

  // The symbiont-config claim, in every place a 1.4 or 2.0 daemon of these homes reads it.
  const claimsHomes = [...new Set([...legacyHomes, resolveClaimsHome()].map((h) => path.resolve(h)))];
  for (const claimsHome of claimsHomes) {
    const claim = readClaim(SYMBIONT_CONFIG_SUBSYSTEM, claimsHome);
    if (claim !== null && !isLegacyOrThis(claim.owner)) {
      blockers.push(`${claim.owner} holds your agents' settings (the ${SYMBIONT_CONFIG_SUBSYSTEM} claim in ${path.join(claimsHome, 'claims')}), and it is not a 1.4 home being cut over.${suggestion(`${claim.owner}/bin/myco`)}`);
    }
  }
  const pinPath = path.join(defaultMycoHome(homeDir), RUNTIME_HOME_FILENAME);
  const pinned = readHomePin(pinPath, { env });
  if (pinned !== null && canonicalPath(pinned) !== canonicalPath(mycoHome)) {
    blockers.push(`this machine is pinned to ${pinned} (${pinPath}), so hooks installed for ${mycoHome} would capture there instead. Run the cutover under that home (MYCO_HOME=${pinned}), or remove the pin if nothing uses it.`);
  }
  const bindings = cutover.projects.flatMap((p) => p.destination.kind !== 'destination' ? [] : [{ ...bindingFor(p, mycoHome, p.destination.serverUrl), serverUrl: p.destination.serverUrl }]);
  for (const p of cutover.projects) {
    const dest = p.destination;
    const fallback = p.fallback === 'server' ? ' (no repository route; sent to --server)'
      : p.fallback === 'default' ? ' (default Deployment; no repository route)' : '';
    out(`   ${p.projectId} from ${p.vault}: ${dest.kind === 'destination' ? `to ${dest.serverUrl}${fallback}` : dest.kind === 'moved' ? `moved to ${dest.serverUrl}; completion recorded` : dest.kind} (${JSON.stringify(p.counts)})`);
  }
  out(`   ${LEGACY_CUTOVER_SCOPE}`);
  for (const line of cutover.strayHistory) out(`   ${line}`);
  for (const b of bindings) {
    if (b.kind === 'absent') out(`   ${cutoverAbsentFolder(b.projectId, b.root)}`);
    if (b.kind === 'elsewhere') out(`   ${cutoverForeignBinding(b.projectId, b.root, b.boundTo, b.serverUrl)}`);
  }
  const roots = bindings.flatMap((b) => (b.kind === 'connect' || b.kind === 'connected' ? [b.root] : []));
  if (roots.length === 0 && cutover.projects.some((p) => p.destination.kind === 'undecided')) {
    blockers.push('no folder a 1.4 project names is here to connect, so there is no membership to point your agents at. Bring the history alone with `myco import --legacy <1.4 home>`.');
  }
  const importingProjects = new Set(cutover.projects.filter((p) => p.destination.kind === 'destination').map((p) => p.projectId));
  const split = importingProjects.size > 0 ? legacySessionSplit(vaults.map((v) => v.vault), machineId, importingProjects) : { thisMachine: 0, otherMachines: {} };
  const elsewhere = Object.entries(split.otherMachines).sort(([a], [b]) => a.localeCompare(b));
  if (split.thisMachine === 0 && elsewhere.length > 0) {
    blockers.push(`every session in the 1.4 vaults was captured under another machine id (${elsewhere.map(([m, n]) => `${m}: ${n}`).join(', ')}), not this machine's (${machineId}), so none would be imported. Run the cutover on the machine that captured them.`);
  }
  const units = attributeLegacyUnits(deps.unitDirs ?? unitDirectories(env, homeDir, platform).concat(platform === 'win32' && !env.MYCO_LAUNCH_AGENTS_DIR?.trim() ? legacyHomes.map(home => ({ dir: path.join(home, 'service'), scope: 'user' as const })) : []), legacyHomes, platform);
  for (const unit of units.unattributable) blockers.push(`${unit.file} runs \`myco daemon\` but names no home (no MYCO_HOME, no working directory), so it cannot be told apart from another installation's. Remove it if it is 1.4's, then run the same command again.`);
  for (const unit of units.boot) blockers.push(`${unit.file} starts ${unit.home}'s 1.4 daemon at boot; remove it as an administrator (\`sudo launchctl bootout system/${unit.label}\` and delete the file), then run the same command again.`);

  const agents = (deps.agents ?? (() => detectMachineInstalledSymbionts().map((m) => m.name)))();
  const previews = roots.length === 0 ? [] : agents.map((agent) => ({ agent, preview: previewGlobalProvision(agent, null, mycoHome, serverUrl, { packageRoot: deps.packageRoot, legacyHomes }) }));
  for (const { agent, preview } of previews) {
    if (preview.kind === 'unknown') blockers.push(`${agent}: no such agent`);
    else if (preview.kind === 'refused') blockers.push(`${agent}: ${preview.detail}${suggestion(preview.detail)}`);
  }
  const provisioned = previews.flatMap(({ agent, preview }) => (preview.kind === 'ready' ? [{ agent, ...preview }] : []));
  const handoverRoots = [...new Set(cutover.projects.flatMap((p) => {
    if (p.root === null || !fs.existsSync(p.root)) return [];
    if (isSafeProjectRoot(p.root)) return [p.root];
    if (p.destination.kind === 'skip') blockers.push(`${p.projectId}: skipped folder ${p.root} is unsafe to inspect for 1.4 registrations; restore its git checkout before handover`);
    return [];
  }))];
  const scanOptions = { homeDir, legacyHomes, ownHome: mycoHome, folders: handoverRoots, allClaudeProjects: true };
  const scanRegistrations = () => {
    const current = scanLegacyRegistrations(scanOptions);
    current.findings = current.findings.filter((finding) => finding.verdict === 'stale' || finding.serversPath?.[0] !== 'projects' || handoverRoots.includes(finding.serversPath[1]));
    return current;
  };
  const scan = scanRegistrations();
  for (const { file, reason } of scan.unreadable) blockers.push(`${file} holds a Myco entry but could not be read (${reason}); fix or move it, then run the same command again.`);
  const displayName = (agent: string) => loadManifests().find((m) => m.name === agent)?.displayName ?? agent;
  const reportedStale = new Set<string>();
  for (const finding of scan.findings.filter((f) => f.verdict === 'stale')) {
    const blocked = provisioned.some(p => p.targets.blocked.some(entry => entry.file === finding.file && entry.keyPath === finding.keyPath));
    const words = staleRegistrationWords(finding, displayName(finding.location.agent), blocked);
    reportedStale.add(words);
    out(`   ${words}`);
  }
  // A connected folder's runtime.command pin naming a 1.4 home's binary is pointed at the 2.0 binary.
  const binary2 = resolveManagedBinaryPath(mycoHome);
  const underHome = (file: string, home: string) => path.resolve(file).startsWith(`${path.resolve(home)}${path.sep}`);
  const runtimePins = roots.flatMap((root) => {
    const pin = path.join(root, '.myco', 'runtime.command');
    let command: string;
    try { command = fs.readFileSync(pin, 'utf8').trim(); } catch { return []; }
    const first = command.split(/\s+/)[0] ?? '';
    const legacy = legacyHomes.some((home) => underHome(first, home)) && !underHome(first, mycoHome);
    return legacy ? [{ pin, command }] : [];
  });
  for (const { pin } of runtimePins) {
    try { preflightProjectPinWrite(pin, homeDir); }
    catch (error) { blockers.push(`${pin}: ${(error as Error).message}`); }
  }
  const foreign = scan.findings.filter((f) => f.verdict === 'foreign' && (f.location.scope === 'project'
    ? roots.some((root) => path.resolve(f.file) === path.resolve(root, f.location.path))
    : f.serversPath?.[0] === 'projects' ? roots.includes(f.serversPath[1]) : true));
  for (const file of [...new Set(foreign.map((f) => f.file))]) {
    const here = foreign.filter((f) => f.file === file);
    const what = here.length === 1 ? `a Myco ${here[0].location.kind === 'mcp' ? 'MCP entry' : here[0].location.kind === 'hooks' ? 'hook' : 'plugin'}` : `${here.length} Myco hooks and entries`;
    blockers.push(`${file} holds ${what} of another installation (\`${here[0].subject}\`${here.length > 1 ? ' and more' : ''}).${suggestion(here[0].subject)}`);
  }
  out('   nothing another installation holds is in the way');
  if (elsewhere.length > 0) {
    out(`   warning: the 1.4 vaults record ${count(elsewhere.reduce((n, [, c]) => n + c, 0), 'session')} under ${elsewhere.map(([m]) => m).join(', ')}, not this machine's id (${machineId}); those sessions are left for that machine to import`);
  }

  // The plan: every change, decided now, in the order it is made.
  const stamp = new Date(cutover.plannedAt).toISOString().replace(/[:.]/g, '-');
  const handledByProvisioning = (finding: LegacyFinding) => provisioned.some((p) => p.agent === finding.location.agent
    && (finding.location.kind === 'mcp' ? p.targets.mcp.includes(finding.file) && (finding.serversPath ?? []).length === 1 : p.targets.hooks === finding.file));
  const removals = scan.findings.filter((f) => f.verdict === 'legacy' && !handledByProvisioning(f));
  const removalFiles = [...new Set(removals.map((f) => f.file))];
  const regular = (file: string) => { try { return fs.lstatSync(file).isFile(); } catch { return false; } };
  const touched = [...new Set([...provisioned.flatMap((p) => p.targets.all), ...removalFiles])].filter(regular);
  const backup = new CutoverBackup(cutoverBackupDir(mycoHome, stamp), 'cutover', platform);
  const stillLegacy = (planned: readonly LegacyFinding[]): Set<string> => {
    const current = scanRegistrations().findings.filter((f) => f.verdict === 'legacy').map(removalOutcome);
    return new Set(planned.map(removalOutcome).filter((o) => current.includes(o)));
  };
  const claimFile = (claimsHome: string) => path.join(claimsHome, 'claims', `${SYMBIONT_CONFIG_SUBSYSTEM}.json`);
  const replaced: EndedConnection[] = [];
  const plan: Array<{ step: number; title: string; actions: Action[] }> = [
    { step: 1, title: 'Back up every agent settings file the cutover changes', actions: touched.flatMap((file) => backupAction(file, backup, mycoHome) ?? []) },
    { step: 2, title: 'Connect every folder a 1.4 project names', actions: bindings.flatMap((b): Action[] => (b.kind !== 'connect' ? [] : [{
      would: `${b.projectId}: would connect ${b.root}`, outcomes: [`connect ${b.root}`],
      run: async () => {
        const entryFile = registryEntryPath(b.root, mycoHome);
        if (fs.existsSync(entryFile)) backup.take(entryFile); else backup.created(entryFile);
        // The sign-in as it stands now, under the lock a renewal holds: one read earlier may have been replaced since.
        withRegistryLock(() => {
          const membership = readDeploymentMembership(b.serverUrl, mycoHome);
          if (membership === null) throw new Error(`${b.projectId}: this machine is no longer signed in to ${b.serverUrl}; run myco login ${b.serverUrl}`);
          replaced.push(...writeRegistryEntry({ ...membership, version: REGISTRY_VERSION, projectId: b.projectId, root: b.root, joinedAt: now(), updatedAt: now() }, { mycoHome, locked: true }));
        }, mycoHome);
        return { lines: [`${b.projectId}: connected ${b.root}`], made: readRegistryEntry(b.root, mycoHome)?.projectId === b.projectId ? [`connect ${b.root}`] : [] };
      },
    }])) },
    { step: 3, title: 'Point the agents 2.0 captures at 2.0', actions: provisioned.map((p): Action => ({
      would: `would set up ${p.displayName}'s ${[...(p.targets.hooks === null ? [] : ['hooks']), ...(p.targets.mcp.length === 0 ? [] : ['tools']), 'skills'].join(', ')} for ${mycoHome}${p.replaces.length > 0 ? `, replacing the 1.4 registrations of ${p.replaces.join(', ')}` : ''}${p.targets.skipped.length === 0 ? '' : `; ${[...new Set(p.targets.blocked.map(staleRegistrationSurface))].join(' and ')} are not set up because stale entries occupy their place`}`,
      outcomes: [`provision ${p.agent}`],
      run: async () => {
        const outcome: ProvisionOutcome = (deps.provision ?? provisionGlobally)(p.agent, null, mycoHome, { packageRoot: deps.packageRoot, legacyHomes, serverUrl });
        if (outcome.kind === 'refused') throw new Error(`${p.agent}: ${outcome.detail}`);
        if (outcome.kind === 'unknown') throw new Error(`${p.agent}: no such agent`);
        return { lines: outcome.detail.split('\n').filter(line => !reportedStale.has(line)), made: [`provision ${p.agent}`] };
      },
    })) },
    { step: 4, title: 'Take 1.4 out of every other place it registered with an agent', actions: [...removalFiles.map((file): Action => {
      const here = removals.filter((f) => f.file === file);
      const agent = here[0].location.agent;
      const captured = Boolean(loadManifests().find((m) => m.name === agent)?.registration?.memberHooksTarget) || here[0].location.kind === 'skills';
      const why = captured ? '' : `; ${displayName(agent)} is no longer captured by Myco 2.0`;
      const hooks = here.filter((f) => f.location.kind === 'hooks').length;
      const replacement = path.join(mycoHome, 'skills', path.basename(file));
      if (here[0].location.kind === 'skills') {
        const repoint = fs.existsSync(replacement);
        return {
          would: repoint
            ? `${displayName(agent)}: would point the skill link ${file} (now to ${here[0].linkTarget}) at ${replacement}`
            : `${displayName(agent)}: would remove the skill link ${file} (to ${here[0].linkTarget}); ${mycoHome} has no such skill`,
          outcomes: here.map(removalOutcome),
          run: async () => {
            backup.link(file, here[0].linkTarget!);
            const lines = removeLegacyRegistrations(file, here, legacyHomes, mycoHome).map((line) => `${displayName(agent)}: ${line}`);
            const left = stillLegacy(here);
            return { lines, made: here.map(removalOutcome).filter((o) => !left.has(o)) };
          },
        };
      }
      const what = [
        ...(hooks > 0 ? [`${hooks} 1.4 hook${hooks === 1 ? '' : 's'}`] : []),
        ...(here.some((f) => f.location.kind === 'mcp') ? [`the \`myco\` MCP entr${here.filter((f) => f.location.kind === 'mcp').length === 1 ? 'y' : 'ies'}`] : []),
        ...(here.some((f) => f.location.kind === 'plugin-file' || f.location.kind === 'plugin-manifest') ? ['the file'] : []),
      ].join(' and ');
      return {
        would: `${displayName(agent)}: would remove ${what} from ${file}${why}`,
        outcomes: here.map(removalOutcome),
        run: async () => {
          const lines = removeLegacyRegistrations(file, here, legacyHomes, mycoHome).map((line) => `${displayName(agent)}: ${line}${why}`);
          const left = stillLegacy(here);
          return { lines, made: here.map(removalOutcome).filter((o) => !left.has(o)) };
        },
      };
    }), ...runtimePins.map(({ pin, command }): Action => ({
      would: `would point ${pin} (now \`${command}\`, a 1.4 binary) at ${binary2}`, outcomes: [`runtime ${pin}`],
      run: async () => {
        if (!earlierCopyHolds(mycoHome, pin)) backup.take(pin);
        writeTrustedProjectPin(pin, `${binary2}\n`, { homeDir, ownerHome: mycoHome, replace: true });
        return { lines: [`pointed ${pin} at ${binary2}`], made: fs.readFileSync(pin, 'utf8').trim() === binary2 ? [`runtime ${pin}`] : [] };
      },
    }))] },
    { step: 5, title: 'Hand the agents\' settings to 2.0', actions: [
      ...claimsHomes.filter((h) => readClaim(SYMBIONT_CONFIG_SUBSYSTEM, h)?.owner !== mycoHome).map((claimsHome): Action => ({
        would: `would point the ${SYMBIONT_CONFIG_SUBSYSTEM} claim in ${path.join(claimsHome, 'claims')} at ${mycoHome}, so a 1.4 daemon that comes back leaves the agents alone`,
        outcomes: [`claim ${claimsHome}`],
        run: async () => {
          if (fs.existsSync(claimFile(claimsHome))) backup.take(claimFile(claimsHome)); else backup.created(claimFile(claimsHome));
          claimSubsystem(SYMBIONT_CONFIG_SUBSYSTEM, mycoHome, { claimsHome });
          if (readClaim(SYMBIONT_CONFIG_SUBSYSTEM, claimsHome)?.owner !== mycoHome) throw new Error(`could not write the ${SYMBIONT_CONFIG_SUBSYSTEM} claim in ${path.join(claimsHome, 'claims')}`);
          return { lines: [`pointed the ${SYMBIONT_CONFIG_SUBSYSTEM} claim in ${path.join(claimsHome, 'claims')} at ${mycoHome}`], made: [`claim ${claimsHome}`] };
        },
      })),
      ...(pinned === null && canonicalPath(mycoHome) !== canonicalPath(defaultMycoHome(homeDir)) ? [{
        would: `would pin this machine to ${mycoHome} (${pinPath})`, outcomes: [`pin ${pinPath}`],
        run: async () => {
          backup.created(pinPath);
          const machinePin = pinMachineHome(mycoHome, { env });
          if (machinePin.kind === 'held' || machinePin.kind === 'unwritable') throw new Error(`could not pin this machine to ${mycoHome} (${pinPath})`);
          return { lines: [`pinned this machine to ${mycoHome} (${pinPath})`], made: [`pin ${pinPath}`] };
        },
      }] : []),
    ] },
    { step: 6, title: 'Stop the 1.4 service', actions: [
      ...units.stop.map((unit): Action => ({
        would: `would stop and remove ${unit.label} (${unit.file}), the 1.4 daemon of ${unit.home}`, outcomes: [`unit ${unit.file}`],
        run: async () => {
          backup.takeLegacyUnit(unit, identifyLegacyExecutable(unit));
          await stopUnit(unit, platform, deps.launchctl, { runner: deps.schtasks, stopDaemon: deps.stopDaemon, sleep: deps.sleep, backupTask: (label, xml, previouslyDisabled) => { backup.scheduledTask(label, xml, previouslyDisabled); } });
          return { lines: [`stopped and removed ${unit.label} (${unit.file})`], made: fs.existsSync(unit.file) ? [] : [`unit ${unit.file}`] };
        },
      })),
      ...legacyHomes.map((home): Action => ({
        would: `would ask ${home}'s running daemon, if any, to exit`, outcomes: [],
        run: async () => {
          const stopped: DaemonStop = await (deps.stopDaemon ?? stopHomeDaemon)(home);
          return { lines: [stopped === 'stopped' ? `${home}: its running daemon exited`
            : stopped === 'none' ? `${home}: no daemon running`
            : `${home}: the daemon answering on its port is not ${home}'s; it was left running`], made: [] };
        },
      })),
    ] },
  ];
  const previousState = readCutoverState(mycoHome);
  const handoverDone = previousState.handover !== undefined && scan.findings.every((f) => f.verdict !== 'legacy') && units.stop.length === 0;
  if (handoverDone) for (const step of plan) if (step.step !== 2) step.actions = [];
  const copies = vaults.map(({ home, vault, digest, counts }) => {
    const held = Object.entries(previousState.backups).find(([file]) => legacyRealpath(file) === vault)?.[1];
    const reused = held !== undefined && held.digest === digest && copyProblem(held.copy, { digest, counts }) === null;
    return { vault, copy: reused ? held.copy : copyPathFor(home, vault, stamp), reused };
  });
  return {
    blockers,
    agents,
    handover: plan.map(({ step, title, actions }) => ({ step, title, actions: actions.map(({ would, outcomes }) => ({ would, outcomes })) })),
    copies,
    execute: async (): Promise<boolean> => {
      const out = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
      const err = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
      let ok = true;
      const step = (n: number, title: string) => out(`${n}. ${title}${dry ? ' (dry run)' : ''}`);
      const problem = (line: string) => { ok = false; err(`   ✗ ${line}`); };
      out(`Cutting over ${legacyHomes.join(', ')} to ${serverUrl}, into ${mycoHome}${chosenBy(cutover.selection ?? null)}`);
      for (const line of preview) out(line);
      if (blockers.length > 0) {
        for (const blocker of blockers) problem(blocker);
        err(nothingChanged(cutover));
        return false;
      }
      const state = readCutoverState(mycoHome);
      const destinationEnd = (projectId: string, serverUrl: string) => heldDestinationEnd(mycoHome, projectId, serverUrl, deps.fetch);
      // History goes to the project of the same id, which an import never creates.
      const { missing, problems } = await checkCutoverDestinations(mycoHome, cutover.projects, deps);
      for (const line of problems) problem(line);
      for (const { projectId, serverUrl: at } of missing) {
        if (cutover.creations?.some(named => named.projectId === projectId && named.serverUrl === at) === false) problem(`${projectId}: ${at} does not hold this project any more, and the preview did not name it; run ${retryCutover(cutover)} again to review the plan`);
      }
      if (!ok) { err(nothingChanged(cutover)); return false; }
      deps.onPlan?.(plan.flatMap((s) => s.actions.flatMap((a) => a.outcomes)));
      if (dry) for (const project of missing) out(`   ${cutoverWillCreate(project)}`);
      else {
        const stopped = await createMissingProjects(mycoHome, missing, { ...deps, onCreated: ({ projectId, name, serverUrl: at, remote }) => {
          out(`   created the project ${name} (${projectId}) on ${at}, ${remote === null ? 'with no repository address' : `with the repository address ${remote}`}`);
          deps.onCheckpoint?.(`created:${projectId}`);
        } });
        if (stopped !== null) { problem(stopped); err(`   Run ${retryCutover(cutover)} again once this is settled.`); return false; }
      }
      let stoppedSources = vaults;
      const consentedSource = JSON.stringify(cutoverSourcePlan(cutover));
      let acknowledgedSource = consentedSource;
      const startingSource = state.pendingSource ?? state.handover?.reconciliation;
      const earlierSessions = startingSource?.after === consentedSource ? startingSource.sessionsAdded : 0;
      const reconcileStoppedSource = async (boundary: string) => {
        const stopped = planCutover(mycoHome, cutover.options, deps, cutover.plannedAt);
        if (stopped.blockers.length > 0 || JSON.stringify(cutoverSourcePlan(stopped, false)) !== JSON.stringify(cutoverSourcePlan(cutover, false))) {
          throw new Error(`the projects, destinations or agents changed during handover; keep the 1.4 data and run ${retryCutover(cutover)} again to review the plan`);
        }
        const before = acknowledgedSource;
        const after = JSON.stringify(cutoverSourcePlan(stopped));
        if (consentedSource !== after && plan.find(s => s.step === 6)!.actions.length === 0) {
          throw new Error(`the stopped source changed after consent; keep the 1.4 data and run ${retryCutover(cutover)} again`);
        }
        const previous = state.pendingSource ?? state.handover?.reconciliation;
        const sessionsAdded = Math.max(0, stopped.vaults.reduce((sum, v) => sum + (v.counts.sessions ?? 0), 0) - vaults.reduce((sum, v) => sum + (v.counts.sessions ?? 0), 0))
          + earlierSessions;
        stoppedSources = stopped.vaults;
        state.pendingSource = before === after && previous?.after === after ? previous : { before, after, sessionsAdded };
        writeState(mycoHome, state);
        deps.onCheckpoint?.(boundary);
        await deps.onStoppedSource?.(stopped);
        acknowledgedSource = after;
      };
      if (!dry) {
        state.version = 2;
        state.migrations ??= {};
        for (const { vault, digest, stamp } of vaults) {
          const held = state.migrations[vault];
          const projects = held?.projects ?? {};
          state.migrations[vault] = { ...stamp, digest, projects };
          for (const p of cutover.projects.filter((p) => p.vault === vault)) {
            const dest = p.destination;
            const previous = projects[p.projectId];
            const destinations = { ...previous?.destinations };
            if (previous?.destination !== undefined && 'key' in previous.destination && held !== undefined) destinations[previous.destination.key] = { serverUrl: previous.destination.serverUrl, digest: held.digest, size: held.size, mtimeMs: held.mtimeMs, vault: previous.vault, transcripts: previous.transcripts, evidence: previous.evidence ?? destinations[previous.destination.key]?.evidence };
            if (dest.kind === 'skip') projects[p.projectId] = { ...previous, destinations, root: p.root, destination: { skip: true, at: now() } };
            else if (dest.kind === 'destination') {
              const same = held?.digest === digest && previous?.destination !== undefined && 'serverUrl' in previous.destination && previous.destination.serverUrl === dest.serverUrl;
              projects[p.projectId] = { ...(same ? previous : {}), root: p.root, destinations, destination: { serverUrl: dest.serverUrl, key: deploymentKeyFor(dest.serverUrl) } };
            }
          }
        }
        writeState(mycoHome, state);
        deps.onCheckpoint?.('destinations');
      }
      for (const { step: n, title, actions } of plan) {
        step(n, title);
        if (actions.length === 0) out('   nothing to do');
        for (const [index, action] of actions.entries()) {
          if (dry) { out(`   ${action.would}`); continue; }
          try {
            const { lines, made } = await action.run();
            for (const line of lines) out(`   ${line}`);
            for (const outcome of made) deps.onAction?.(outcome);
            const missed = action.outcomes.filter((o) => !made.includes(o));
            if (missed.length > 0) throw new Error(`the cutover planned changes it did not make: ${missed.join('; ')}`);
            if (n === 6 && cutover.options.requireSourceMatch) await reconcileStoppedSource(`stopped-source:${index}`);
            deps.onCheckpoint?.(`action:${n}:${index}`);
          } catch (error) {
            problem(error instanceof Error ? error.message : String(error));
            err(`   ${n < 6 ? 'The 1.4 service is left running, and nothing was imported' : 'Nothing was imported'}; run ${retryCutover(cutover)} again once this is settled.`);
            if (backup.all.length > 0) err(`   Recovery instructions: ${path.join(backup.dir, RESTORE_FILE)}`);
            return false;
          }
        }
        if (!dry && n === 2) for (const line of await replacedLines(replaced, mycoHome, deps, true)) out(`   ${line}`);
        if (!dry && n === 4) {
          const kept = backup.pruneUnchanged().filter((e) => 'backup' in e);
          if (kept.length > 0) {
            out(`   backed up ${kept.length} settings file${kept.length === 1 ? '' : 's'} the cutover changed to ${backup.dir} (${MANIFEST_FILE} lists each original and its copy):`);
            for (const entry of kept) out(`     ${entry.original}`);
          }
          const left = scanRegistrations().findings.filter((f) => f.verdict === 'legacy');
          if (left.length > 0) {
            for (const f of left) problem(`${f.file} still holds a 1.4 registration (\`${f.subject}\`)`);
            err(`   The 1.4 service is left running, and nothing was imported; run ${retryCutover(cutover)} again once this is settled.`);
            return false;
          }
        }
      }
      if (!dry) {
        if (cutover.options.requireSourceMatch) {
          await reconcileStoppedSource('stopped-source:final');
          for (const source of stoppedSources) {
            const receipt = state.migrations![source.vault]!;
            if (receipt.digest !== source.digest) for (const project of Object.values(receipt.projects)) { delete project.vault; delete project.transcripts; }
            state.migrations![source.vault] = { ...source.stamp, digest: source.digest, projects: receipt.projects };
          }
        }
        state.handover = { at: now(), legacyHomes, agents, ...(state.pendingSource ? { reconciliation: state.pendingSource } : {}) };
        delete state.pendingSource;
        writeState(mycoHome, state);
        if (cutover.options.requireSourceMatch) deps.onCheckpoint?.('quiescent');
        deps.onCheckpoint?.('handover');
      }
      if (!dry && backup.all.length > 0) {
        out(`   To undo these changes by hand, run the commands in ${path.join(backup.dir, RESTORE_FILE)}; ${MANIFEST_FILE} beside it lists every file, entry and link.`);
      }

      // 7. The copies, reused only while they hold what the vault holds now.
      step(7, 'Copy every 1.4 vault and check the copy');
      const copies = new Map<string, string>();
      for (const { home, vault, digest } of stoppedSources) {
        try {
          const before = legacyVaultStamp(vault);
          const content = readVaultContent(vault);
          if (cutover.options.requireSourceMatch && content.digest !== digest) throw new Error(`${vault} changed after the stop; keep its data and run ${retryCutover(cutover)} again`);
          const held = Object.entries(state.backups).find(([file]) => legacyRealpath(file) === vault)?.[1];
          const reused = held !== undefined && held.digest === content.digest && copyProblem(held.copy, content) === null;
          const copy = reused ? held.copy : copyPathFor(home, vault, stamp);
          const changed = held === undefined ? '' : ' (the vault changed since the earlier copy)';
          if (dry) { out(`   ${reused ? 'would reuse' : 'would copy'} ${vault} (${JSON.stringify(content.counts)}) to ${copy}${changed}`); copies.set(vault, vault); continue; }
          const verified = reused ? content : backupVault(vault, copy);
          const after = legacyVaultStamp(vault);
          if (JSON.stringify(before) !== JSON.stringify(after) || verified.digest !== content.digest) throw new Error(`${vault} changed while it was copied; keep its data and run ${retryCutover(cutover)} again`);
          const plannedProjects = cutover.projects.filter((p) => p.vault === vault).map(({ projectId, root }) => ({ projectId, root }));
          const copiedProjects = legacyProjectRoots([copy]).map(({ projectId, root }) => ({ projectId, root }));
          if (JSON.stringify(plannedProjects) !== JSON.stringify(copiedProjects)) throw new Error(`${vault}: its projects or folders changed during handover; run ${retryCutover(cutover)} again to confirm their destinations`);
          const receipt = state.migrations![vault];
          if (receipt.digest !== verified.digest) for (const project of Object.values(receipt.projects)) { delete project.vault; delete project.transcripts; }
          state.migrations![vault] = { ...after, digest: verified.digest, projects: receipt.projects };
          state.backups[vault] = { copy, counts: verified.counts, digest: verified.digest, at: reused ? held.at : now() };
          writeState(mycoHome, state);
          deps.onCheckpoint?.('copy');
          copies.set(vault, copy);
          out(reused ? `   ${vault}: copied earlier to ${copy}, and the copy still holds what the vault holds`
            : `   ${vault}: copied to ${copy}${changed}, and the copy matches (${JSON.stringify(verified.counts)})`);
        } catch (error) {
          problem((error as Error).message);
        }
      }
      if (copies.size !== vaults.length) { problem(`not every vault has a verified copy; nothing was imported. Run ${retryCutover(cutover)} again once this is settled`); return false; }

      // 8. The imports.
      step(8, 'Bring each project\'s 1.4 history to its Deployment');
      out(cutover.options.importTranscripts
        ? '   Optional import requested: earlier agent transcripts from the configured harness homes for each routed project, including --map directories, will be imported.'
        : `   Importing earlier agent transcripts is optional; use ${transcriptCommand(cutover)}.`);
      const importedProjects = new Map<string, LegacyImportReport['projects']>();
      const imported = await withImportInterrupt(deps.signal, async (signal) => {
        const importDeps = { fetch: deps.fetch, now: deps.now, mycoHome, machineId, sleep: deps.sleep, signal, pace: deps.pace ?? IMPORT_PACE_PER_MINUTE };
        for (const project of cutover.projects) {
          const dest = project.destination;
          if (dest.kind !== 'destination') continue;
          if (signal.aborted) return false;
          const receipt = state.migrations?.[project.vault]?.projects[project.projectId];
          let deleted: string[] = [];
          const resumedVault = completedLegacyVault(receipt?.vault);
          const finishTerminal = (endedBy: 'project_archived' | 'project_deleted') => {
            if (!dry && receipt !== undefined && completedLegacyVault(receipt.vault)) {
              receipt.transcripts = { state: 'none', at: now(), endedBy };
              writeState(mycoHome, state);
              deps.onCheckpoint?.(`transcripts:${project.projectId}`);
            }
            out(`   ${legacyMovedNotice(projectNames.get(project.projectId)!, endedBy === 'project_archived' ? 'archived' : 'deleted')}`);
          };
          if (!resumedVault) {
            const legacy: LegacyImportReport = await runLegacyImport({ sources: [copies.get(project.vault)!], project: project.projectId, serverUrl: dest.serverUrl, dryRun: dry, includeTranscripts: cutover.options.importTranscripts === true, transcriptCommand: transcriptCommand(cutover) }, { ...importDeps, progress: (l) => out(`   ${l}`) });
            for (const line of legacyReportLines(legacy, dry, { policySummary: false })) out(`   ${line}`);
            importedProjects.set(dest.serverUrl, [...(importedProjects.get(dest.serverUrl) ?? []), ...legacy.projects]);
            const complete = legacy.refused === undefined && legacy.projects.length > 0 && legacy.projects.every(legacyProjectImportComplete);
            if (!dry && receipt !== undefined) {
              const failures = legacy.projects.flatMap((p) => [...p.failures, ...p.refusals].map((what) => ({ what, cause: p.stoppedBy ?? Object.keys(p.causes ?? {})[0] ?? p.endedBy ?? 'fault' })));
              if (legacy.refused !== undefined) failures.push({ what: legacy.refused, cause: 'refused' });
              receipt.vault = { state: complete ? 'complete' : legacy.refused === undefined ? 'partial' : 'refused', at: now(), failures, endedBy: legacy.projects.find((p) => p.endedBy !== undefined)?.endedBy };
              writeState(mycoHome, state);
              deps.onCheckpoint?.(`vault:${project.projectId}`);
            }
            if (legacy.refused !== undefined) { problem(legacy.refused); out(`   ${stoppedByLine(legacy.refused)}`); }
            if (signal.aborted) return false;
            if (!complete && !dry) problem(`${project.projectId}: the Deployment refused or failed part of the 1.4 history (above); resolve the named refusals or failures, then run ${retryCutover(cutover)} again`);
            deleted = legacy.deleted;
          } else {
            deleted = readLegacyVault(copies.get(project.vault)!).filter(source => source.projectId === project.projectId).flatMap(source => legacyDeletedSessionIds(source, machineId));
            out(`   vault history for ${project.projectId} is confirmed`);
          }
          if (!cutover.options.importTranscripts) {
            if (receipt?.transcripts?.state === 'partial') problem(`${project.projectId}: an earlier transcript import did not finish; run ${transcriptCommand(cutover)} to resume it`);
            continue;
          }
          if (resumedVault) {
            const endedBy = await destinationEnd(project.projectId, dest.serverUrl);
            if (endedBy === 'project_archived' || endedBy === 'project_deleted') {
              finishTerminal(endedBy);
              continue;
            }
            if (endedBy !== 'active') {
              problem(legacyConfirmationHint(endedBy) ?? 'The transcript destination is unconfirmed; Myco will check again. Keep the 1.4 data.');
              continue;
            }
          }
          if (dry) { out(`   would then import agent transcripts for ${project.projectId} on ${dest.serverUrl}`); continue; }
          const hasTranscriptBinding = listRegistryEntries(mycoHome).some((b) => b.projectId === project.projectId && deploymentUrl(b.serverUrl) === dest.serverUrl);
          if (!hasTranscriptBinding) {
            if (receipt !== undefined) { receipt.transcripts = { state: 'none', at: now() }; writeState(mycoHome, state); deps.onCheckpoint?.(`transcripts:${project.projectId}`); }
            continue;
          }
          const transcripts: ImportReport = await importUntilSettled(
            { serverUrl: dest.serverUrl, project: project.projectId, mappings: parsed.mappings, windowDays: LEGACY_WINDOW_DAYS, maxPerAgent: LEGACY_MAX_PER_AGENT, exclude: new Set(deleted) },
            { ...importDeps, discovery: folderTranscriptDiscovery, progress: (l) => out(`   ${l}`) },
          );
          const transcriptsComplete = transcriptImportComplete(transcripts) && transcripts.projects.every((p) => !p.notAttempted);
          if (!transcriptsComplete && completedLegacyVault(receipt?.vault)) {
            const endedBy = await destinationEnd(project.projectId, dest.serverUrl);
            if (endedBy === 'project_archived' || endedBy === 'project_deleted') { finishTerminal(endedBy); continue; }
          }
          if (receipt !== undefined) {
            receipt.transcripts = { state: transcriptsComplete ? 'complete' : 'partial', at: now(), endedBy: transcripts.stoppedBy ?? transcripts.refused ?? transcripts.projects.find((p) => p.endedBy !== undefined)?.endedBy };
            writeState(mycoHome, state);
            deps.onCheckpoint?.(`transcripts:${project.projectId}`);
          }
          if (transcripts.refused !== undefined) problem(transcripts.refused);
          for (const line of reportLines(transcripts, false)) out(`   ${line}`);
          if (!transcriptsComplete) {
            const why = transcripts.projects.filter((p) => p.endedBy !== undefined).map((p) => `${p.projectId}: ${p.stoppedBy ?? transcripts.stoppedBy ?? STOPPED_WORDS[p.endedBy!] ?? p.endedBy}`);
            problem(`the transcript import stopped before it finished (${why.join('; ') || transcripts.stoppedBy || transcripts.refused || 'no reason given'}); run ${transcriptCommand(cutover)} again to finish it`);
          }
        }
        return !signal.aborted;
      });
      if (!imported || dry) return ok && imported;
      // 9. This machine's settings: the Deployment's are cached for the hooks, and 1.4's plan folders are named, never
      // carried: they are set on the dashboard, where each machine's settings are kept.
      step(9, 'Name the plan folders 1.4 watched, which this machine sets on the dashboard');
      for (const destination of new Set(cutover.projects.flatMap(p => p.destination.kind === 'destination' ? [p.destination.serverUrl] : []))) {
        const membership = readDeploymentMembership(destination, mycoHome);
        if (membership === null) out(`   this machine is no longer signed in to ${destination}, so its settings there were not read`);
        else await seedMachineSettings({ serverUrl: membership.serverUrl, token: membership.token }, { mycoHome, fetch: deps.fetch });
        deps.onCheckpoint?.(`settings:${destination}`);
      }
      const legacyPlanDirs = [...new Set(legacyHomes.flatMap(legacyPlanDirsOf))];
      if (legacyPlanDirs.length === 0) out('   1.4 watched no extra plan folders on this machine');
      else {
        out(`   1.4 also watched these plan folders: ${legacyPlanDirs.join(', ')}`);
        out(`   to keep any, add it in ${machineSettingsLocation(deploymentUrl(serverUrl))}`);
      }
      for (const [destination, projects] of importedProjects) {
        const policySummary = legacyPolicySummary(projects);
        if (policySummary !== null) out(`${destination}: ${policySummary}`);
      }
      out(ok ? 'Cutover complete.' : `Cutover finished with the problems above; run ${retryCutover(cutover)} again once they are settled.`);
      return ok;
    },
  };
}

/** The extra plan folders a 1.4 home's machine configuration names, or none where it names none or cannot be read. */
export function legacyPlanDirsOf(home: string): string[] {
  try {
    const parsed = parseYaml(fs.readFileSync(path.join(home, 'config.yaml'), 'utf8')) as { capture?: { plan_dirs?: unknown } } | null;
    const dirs = parsed?.capture?.plan_dirs;
    return Array.isArray(dirs) ? dirs.filter((d): d is string => typeof d === 'string' && d.length > 0) : [];
  } catch {
    return [];
  }
}
