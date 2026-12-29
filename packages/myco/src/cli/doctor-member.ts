/** Member doctor checks and output formatting. */
import { readInstallation, SOURCE_BUILD_REASON } from '@myco/install/installation.js';
import { isDevelopmentVersion } from '../../scripts/release-policy.mjs';
import { readProvisionRecord } from '@myco/member/provision-record.js';
import { readAutomaticUpdate, automaticUpdateWords } from '@myco/member/automatic-update-state.js';
import { readAutomaticUpdatePreference, readUpdateChannelPreference } from '@myco/install/marker-reader.js';
import { installedBinaryPath } from '@myco/runtime/binary-resolution.js';
import { readBinaryVersion, LIVE_MEMBER_VERSION_TIMEOUT_MS } from '@myco/runtime/binary-version.js';
import { selfExec } from '@myco/runtime/self-exec.js';
import fs from 'node:fs';
import path from 'node:path';
import { findCorePackageRoot } from '@myco/utils/find-package-root.js';
import { getPluginVersion } from '@myco/version.js';
import { fileURLToPath } from 'node:url';
import { exportedServerUrl } from '@myco/member/diagnostics.js';
import { resolveProjectRoot } from '@myco/project-root.js';
import { resolveMycoHomeWithSource, defaultMycoHome, readMachineHomePin, type MycoHomeSource } from '@myco/paths/home.js';
import { readRegistryEntry, readRegistryEntryResult, deploymentUrl } from '@myco/member/registry.js';
import { soleDeploymentMembership } from '@myco/member/token-pairing.js';
import { loadManifests } from '@myco/symbionts/detect.js';
import { resolveMemberProjectRoot } from '@myco/member/credential.js';
import { memberHomeFor } from '@myco/member/home-for-folder.js';
import { SymbiontInstaller, type MemberMcpInspection } from '@myco/symbionts/installer.js';

/** Column width for the check name in output. */
const NAME_COL_WIDTH = 17;

/** Prefix for indented continuation lines (e.g. multi-line agent output). */
const CONTINUATION_INDENT = ' '.repeat(NAME_COL_WIDTH);

// --- Types ---

/** What a check failed on, in a closed vocabulary a report carries where its detail text cannot go. */
export type DoctorReason = 'home_pin_missing' | 'mcp_entry_absent' | 'mcp_target_unreadable' | 'mcp_entry_http' | 'mcp_entry_stdio' | 'mcp_entry_unknown_transport' | 'mcp_entry_no_credential'
  | 'binary_manifest_missing' | 'binary_manifest_unreadable' | 'binary_manifest_unversioned'
  | 'binary_version_skew' | 'binary_version_current'
  | 'mcp_cwd_ambiguous' | 'mcp_cwd_elsewhere' | 'mcp_server_mismatch' | 'mcp_server_stale'
  | 'mcp_project_untrusted' | 'mcp_project_override' | 'mcp_home_mismatch'
  | 'runtime_pin_refused' | 'runtime_pin_redundant' | 'runtime_pin_target_absent' | 'runtime_pin_override';

export interface DoctorCheck {
  name: string;
  status: import('../member/diagnostics.js').CheckFacts['status'];
  detail: string;
  /** Compact outcome for the default report. */
  summary?: string;
  /** Several findings of one check, each on a line of its own: those of the default report, and those of the detailed one. */
  lines?: { short: readonly string[]; all: readonly string[] };
  /** Informational observations shown only in the detailed report. */
  detailOnly?: boolean;
  /** Agents whose global tools configuration this check verified. */
  toolsAgents?: readonly string[];
  /** Absent where a check has only one way to fail, which its name already says. */
  reason?: DoctorReason;
  /** The symbiont a check names, where it names one. */
  symbiont?: string;
  /** The configuration scope a check read, where it read one. */
  scope?: 'global' | 'project' | 'local';
  /** The project root a check is about, where its answer holds for that root alone. */
  root?: string;
  toolsDeployment?: string;
  projectId?: string;
  memberHome?: string;
  homeSource?: MycoHomeSource;
  configPath?: string;
  context?: MemberMcpInspection['context'];
  folder?: string;
  fixable: boolean;
  fixId?: 'runtime-pin-redundant';
  fixData?: Record<string, unknown>;
}

/**
 * The worker login service for each Deployment the member home holds a
 * membership of: installed or not, held by the platform or not, and which
 * process on this machine serves the Deployment. Member-only machines need no executor.
 */
export async function checkWorkerServices(vaultDir: string, deps: import('./worker-service.js').WorkerServiceDeps = {}): Promise<DoctorCheck[]> {
  const { resolveProjectRoot } = await import('../project-root.js');
  const { resolveMycoHome } = await import('../paths/home.js');
  const { deploymentUrl, listDeploymentMemberships } = await import('../member/registry.js');
  const { describeWorkerService, workerServiceWords, nativeDeploymentUrls } = await import('./worker-service.js');
  const { listWorkerUnits } = await import('../runner/service.js');
  const { isLiveRunner, listRunnerRecordsResult } = await import('../runner/runner-registry.js');
  const { resolveHomeDir } = await import('../paths/home.js');
  const mycoHome = deps.mycoHome ?? resolveMycoHome({ cwd: resolveProjectRoot(vaultDir) });
  const urls = new Set([
    ...listDeploymentMemberships(mycoHome).map((membership) => deploymentUrl(membership.serverUrl)),
    ...listWorkerUnits(deps.home ?? resolveHomeDir(), deps.platform).filter((unit) => unit.mycoHome === mycoHome).flatMap((unit) => unit.serverUrl === null ? [] : [unit.serverUrl]),
  ]);
  // A runner is reported as one; here only the worker service it replaced would be left to remove.
  const runnerUrls = new Set(listRunnerRecordsResult(mycoHome).records.filter(isLiveRunner).map(({ serverUrl }) => deploymentUrl(serverUrl)));
  const checks: DoctorCheck[] = [...urls].flatMap((url): DoctorCheck[] => {
    const service = describeWorkerService(url, { ...deps, mycoHome });
    if (service?.installed !== true && runnerUrls.has(url)) return [];
    const words = workerServiceWords(service);
    if (service?.installed === true) return [{ name: 'Worker service', status: 'warn', detail: `${url}: retired legacy worker installed. Remove it with myco worker uninstall --server ${url}.`, fixable: false }];
    return [{ name: 'Worker service', status: words.status, detail: `${url}: ${words.line}`, fixable: false }];
  });
  const nativeUrls = await (deps.ownDeploymentUrls ?? nativeDeploymentUrls)(mycoHome);
  if (nativeUrls.length > 0) checks.push({
    name: 'Agent execution', status: 'ok', fixable: false,
    detail: `This native Deployment serves its queue without running agent work. To opt in this machine or another, run \`myco runner register ${nativeUrls[0]}\`, then \`myco runner install\`; use the Deployment's reachable address on another machine.`,
  });
  return checks;
}

/**
 * Whether this project's membership resolves for the symbionts set up on this
 * machine: the machine pin for a non-default home, and the Myco MCP server each
 * symbiont declares.
 *
 * The effective entry is read using the symbiont's scope precedence. The
 * check reports its scope, transport, and whether
 * it is the entry provisioning writes — the one carrying this member's
 * credential — or that a target could not be read. It reports what the
 * configuration declares, never that a server answers or that a credential
 * authenticates.
 */
export function checkMemberMcpResolution(
  vaultDir: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { registryRead?: 'migrate' | 'strict'; folder?: string; mycoHome?: string } = {},
): DoctorCheck[] {
  const root = resolveProjectRoot(vaultDir);
  const homeChoice = memberHomeFor(opts.folder ?? root, env);
  const home = opts.mycoHome ?? homeChoice.home;
  // Strict reads leave legacy entries unchanged and acquire no write lock.
  const strict = opts.registryRead === 'strict' ? readRegistryEntryResult(root, home) : null;
  const membership = strict !== null
    ? (strict.status === 'present' ? strict.entry : null)
    : readRegistryEntry(root, home);
  if (membership === null) return [];
  // The project's recorded Deployment is the expected tools destination.
  const selectedDeployment = deploymentUrl(membership.serverUrl);
  const selectedDisplay = deploymentUrl(exportedServerUrl(selectedDeployment) ?? 'unavailable');
  const checks: DoctorCheck[] = [];
  const homeDir = env.HOME && env.HOME.length > 0 ? env.HOME : undefined;
  const nonDefaultHome = path.resolve(home) !== path.resolve(defaultMycoHome(homeDir));
  if (nonDefaultHome && readMachineHomePin({ env: {}, homeDir })?.home !== path.resolve(home)) {
    checks.push({
      name: 'Member MCP resolution',
      status: 'warn',
      detail: `this project's membership lives in ${home}, but the machine pin (${path.join(defaultMycoHome(homeDir), 'runtime.home')}) does not name it; an MCP server started outside ${root} resolves the default home and finds no membership. Run \`MYCO_HOME=${home} myco member join\` again to pin the machine.`,
      summary: `This repository's Myco home is not selected for your agents. Run \`MYCO_HOME=${home} myco member join\` from this repository.`,
      reason: 'home_pin_missing',
      scope: 'global',
      fixable: false,
    });
  }
  // Inspection applies local, project and user configuration precedence.
  // Counted as a report reads it: no migration, and an entry it could not read is not one it can claim resolves.
  const soleMembership = soleDeploymentMembership(home);
  const fallbackHomeChoice = resolveMycoHomeWithSource({ env });
  const fallbackMembership = path.resolve(fallbackHomeChoice.home) === path.resolve(home) ? soleMembership : soleDeploymentMembership(fallbackHomeChoice.home);
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const TRANSPORT_REASON = { http: 'mcp_entry_http', stdio: 'mcp_entry_stdio' } as const;
  for (const manifest of loadManifests()) {
    if (!manifest.registration) continue;
    const global = new SymbiontInstaller(manifest, root, packageRoot, false, home).forProjectFolder(opts.folder);
    const seen = global.inspectMemberMcp(selectedDeployment, true);
    if (seen.length === 0) continue;

    for (const target of seen.filter((t) => t.present)) {
      const clientRoots = target.context === 'client-roots';
      const knownRoots = manifest.registration.memberMcpClientRoots === true;
      const clientHomeChoice = clientRoots && !knownRoots ? fallbackHomeChoice : homeChoice;
      const report = (check: DoctorCheck): void => { checks.push({ memberHome: clientHomeChoice.home, homeSource: clientHomeChoice.source,
        configPath: target.configPath, context: target.context, root, folder: opts.folder ?? root, ...check,
        ...(path.resolve(clientHomeChoice.home) === path.resolve(home) ? {} : { status: 'warn' as const, reason: 'mcp_home_mismatch' as const, toolsDeployment: undefined,
          detail: `${manifest.displayName}'s client resolves ${clientHomeChoice.home} via ${clientHomeChoice.source}, while this project's connection is stored in ${home}. Select that home with MYCO_HOME or ${clientRoots && !knownRoots ? 'a matching machine home pin' : 'a trusted home pin'} before relying on its tools.` }),
      }); };
      const configuredDisplay = target.configuredDeployment === undefined ? undefined : exportedServerUrl(target.configuredDeployment);
      const toolsDeployment = configuredDisplay == null ? undefined : deploymentUrl(configuredDisplay);
      if (target.trusted === false || target.shadowed === true) {
        report({
          name: 'Member MCP resolution', status: 'warn', symbiont: manifest.name, scope: target.scope, root,
          toolsDeployment: toolsDeployment ?? selectedDisplay, projectId: membership.projectId, fixable: false,
          reason: target.trusted === false ? 'mcp_project_untrusted' : 'mcp_project_override',
          detail: target.trusted === false
            ? `${manifest.displayName}'s local Myco tools for ${root} are unavailable until you open that folder in ${manifest.displayName}, accept its project trust dialog, and reconnect Myco with /mcp. Their configured Deployment is ${selectedDisplay}.`
            : `${manifest.displayName}'s project configuration overrides the managed Myco tools for ${root}; review its Myco entry before relying on the project's Deployment ${selectedDisplay}.`,
        });
        continue;
      }
      // An entry that does not carry this member's credential cannot
      // authenticate or resolve the membership, whatever it routes over.
      if (!target.carriesCredential) {
        report({
          name: 'Member MCP resolution',
          status: 'warn',
          detail: `${manifest.displayName}'s ${target.scope} configuration declares a Myco MCP server that carries no member credential, so it resolves no membership. Run \`myco member join --provision ${manifest.name}\`.`,
          reason: 'mcp_entry_no_credential',
          scope: target.scope,
          symbiont: manifest.name,
          fixable: false,
        });
        continue;
      }
      const readableMembership = clientRoots ? fallbackMembership : soleMembership;
      const soleMatches = readableMembership !== null && deploymentUrl(readableMembership.serverUrl) === selectedDeployment;
      if (target.transport === 'stdio') {
        const cwd = target.declaredCwd !== null && path.isAbsolute(target.declaredCwd) ? target.declaredCwd : null;
        const resolves = clientRoots ? knownRoots || soleMatches : target.sessionCwd === true || (cwd === null
          ? soleMatches : path.resolve(resolveMemberProjectRoot(cwd)) === path.resolve(root));
        if (!resolves) {
          report({
            name: 'Member MCP resolution',
            status: 'warn',
            detail: clientRoots
              ? `${manifest.displayName}'s client sends no roots and this machine has no sole readable Deployment membership, so a client that sends no roots gets no tools here.`
              : cwd === null
              ? `${manifest.displayName} starts its MCP server in a directory of its own choosing and its ${target.scope} entry names no absolute one, so it resolves this project's membership only where this machine holds exactly one readable one.`
              : `${manifest.displayName}'s ${target.scope} entry starts its MCP server in a directory that is not ${root}, so it resolves another project's membership or none.`,
            reason: cwd === null ? 'mcp_cwd_ambiguous' : 'mcp_cwd_elsewhere',
            scope: target.scope,
            root: clientRoots ? root : cwd === null ? undefined : root,
            symbiont: manifest.name,
            fixable: false,
          });
          continue;
        }
      }
      // Headers are minted for the Deployment the helper names and sent to the
      // one the URL names. Whether those two agree is true of the entry itself;
      // whether they name this project's Deployment is true of this project.
      if (target.deploymentsAgree === false) {
        report({
          name: 'Member MCP resolution',
          status: 'warn',
          detail: `${manifest.displayName}'s ${target.scope} entry sends its headers to a Deployment its helper does not mint them for.`,
          reason: 'mcp_server_mismatch',
          root: undefined,
          scope: target.scope,
          symbiont: manifest.name,
          fixable: false,
        });
        continue;
      }
      if (target.namesExpectedDeployment === false) {
        report({
          name: 'Member MCP resolution',
          status: 'warn',
          detail: `${manifest.displayName}'s ${target.scope} tools reach ${toolsDeployment ?? 'another Deployment'} instead of this project's Deployment ${selectedDisplay}.`,
          toolsDeployment,
          projectId: membership.projectId,
          reason: 'mcp_server_stale',
          scope: target.scope,
          root,
          symbiont: manifest.name,
          fixable: false,
        });
        continue;
      }
      const contextCondition = target.sessionCwd === true ? ' when the client supplies this session folder'
        : clientRoots ? (knownRoots
          ? ' when connected client roots resolve to this Project; wholly unconnected roots require one readable Deployment membership without a Project header'
          : ' without client roots, with exactly one readable Deployment membership and no Project header')
          + (fallbackMembership === null ? '; a client that sends no roots gets no tools here' : '; clients without roots use the sole readable Deployment membership without a Project header')
          : target.transport === 'stdio' && target.declaredCwd === null ? ' with exactly one readable Deployment membership, without a Project header' : '';
      // A member entry is on disk; whether the server answers is not read here.
      // One that names no transport cannot be dialed, so it is a warning that
      // keeps its own reason.
      report({
        name: 'Member MCP resolution',
        status: target.transport === null ? 'warn' : 'ok',
        detail: target.transport === null
          ? `${manifest.displayName}'s ${target.scope} configuration declares a member entry that names neither a URL nor a launcher, so nothing can reach it.`
          : `${manifest.displayName}'s ${target.scope} tools are configured for ${selectedDisplay}, Project ${membership.projectId}, over ${target.transport}${contextCondition}; runtime reach was not checked.`,
        reason: target.transport === null ? 'mcp_entry_unknown_transport' : TRANSPORT_REASON[target.transport],
        scope: target.scope,
        symbiont: manifest.name,
        root,
        toolsDeployment: toolsDeployment ?? selectedDisplay,
        projectId: membership.projectId,
        fixable: false,
      });
    }
    for (const target of seen.filter((t) => !t.readable)) {
      checks.push({
        name: 'Member MCP resolution',
        status: 'warn',
        detail: `${manifest.displayName}'s ${target.scope} MCP configuration could not be read, so whether the member's server is declared there is unknown.`,
        reason: 'mcp_target_unreadable',
        scope: target.scope,
        symbiont: manifest.name,
        fixable: false,
      });
    }
    // A symbiont this machine never installed resolves targets all the same, so
    // an absent entry is a finding only where the hooks say it was installed.
    // That gate decides nothing about a target already reported above.
    const quiet = seen.every((target) => !target.present && target.readable);
    if (quiet && global.isConfigured()) {
      checks.push({
        name: 'Member MCP resolution',
        status: 'warn',
        detail: `${manifest.displayName} is set up for capture but declares no Myco MCP server, so it reads no project intelligence. Run \`myco member join --provision ${manifest.name}\`.`,
        reason: 'mcp_entry_absent',
        scope: 'global',
        symbiont: manifest.name,
        fixable: false,
      });
    }
  }
  return checks;
}

// --- Output formatting ---

/** Status label width (visible characters). */
const STATUS_COL_WIDTH = 6;

const STATUS_LABELS: Record<DoctorCheck['status'], { text: string; color: string }> = {
  'not-checked': { text: 'not checked', color: '\x1b[90m' },
  info: { text: 'info', color: '\x1b[90m' },
  ok: { text: 'ok', color: '\x1b[32m' },
  fail: { text: 'FAIL', color: '\x1b[31m' },
  warn: { text: '!!', color: '\x1b[33m' },
};

export function formatCheck(check: DoctorCheck): string {
  const name = check.name ? check.name.padEnd(NAME_COL_WIDTH) : CONTINUATION_INDENT;
  const { text, color } = STATUS_LABELS[check.status];
  const paddedText = text.padEnd(Math.max(STATUS_COL_WIDTH, text.length + 1));
  const context = check.configPath === undefined ? '' : `\n${CONTINUATION_INDENT}folder: ${check.folder}; config: ${check.configPath}; context: ${check.context}; Myco home: ${check.memberHome} (${check.homeSource})`;
  return `  ${name}${color}${paddedText}\x1b[0m${check.detail}${context}`;
}

/** Compare the running binary version with its installed package manifest. */
export function checkBinaryVersionSkew(baked = getPluginVersion(), argv0 = process.argv[0]): DoctorCheck {
  // Existing package installs retain their manifest for version comparison.
  const installedRoot = argv0 ? findCorePackageRoot(path.dirname(argv0)) : null;
  if (!installedRoot) {
    return { name: 'Binary version', status: 'warn', detail: `binary baked at ${baked}; could not find installed package.json to compare`, reason: 'binary_manifest_missing', fixable: false };
  }
  let installedVersion = '';
  try {
    installedVersion = (JSON.parse(fs.readFileSync(path.join(installedRoot, 'package.json'), 'utf-8')) as { version?: string }).version ?? '';
  } catch (err) {
    return { name: 'Binary version', status: 'warn', detail: `binary baked at ${baked}; could not read installed package.json: ${(err as Error).message}`, reason: 'binary_manifest_unreadable', fixable: false };
  }
  if (!installedVersion) {
    return { name: 'Binary version', status: 'warn', detail: `binary baked at ${baked}; installed package.json has no version`, reason: 'binary_manifest_unversioned', fixable: false };
  }
  if (installedVersion !== baked) {
    return {
      name: 'Binary version',
      status: 'fail',
      detail: `installed package.json says ${installedVersion} but binary --version reports ${baked} (install the release binary with https://myco.sh/install.sh or https://myco.sh/install.ps1; use --replace-1.4 (PowerShell: -Replace14) when moving from 1.4)`,
      reason: 'binary_version_skew',
      fixable: false,
    };
  }
  return { name: 'Binary version', status: 'ok', detail: baked, reason: 'binary_version_current', fixable: false };
}

/**
 * Machine runtime pin health.
 *
 * The pin is an operator override that wins over every other resolution
 * source; its absence is the normal state and emits no row. A pin naming the
 * managed binary is redundant and removable; a pin whose target is gone
 * breaks every consumer, with no fallback behind it.
 *
 * Pure classifier; {@link checkRuntimePin} injects the live values.
 */
export function classifyRuntimePin(args: {
  facts: import('../runtime/binary-resolution.js').ResolutionFacts;
  /** Whether the pin's target is present on disk. */
  pinTargetExists: boolean;
}): DoctorCheck | null {
  const { facts, pinTargetExists } = args;
  if (!facts.pin || !facts.pinPath) {
    if (facts.pinRefusal) {
      return {
        name: 'Runtime pin',
        status: 'fail',
        detail: `${facts.pinRefusal.pinPath} exists but is refused (${facts.pinRefusal.reason}) — `
          + 'every consumer ignores it. Fix its ownership/permissions (0644) or remove it.',
        reason: 'runtime_pin_refused',
        fixable: false,
      };
    }
    return null;
  }

  if (facts.pin === facts.managedBinary) {
    return {
      name: 'Runtime pin',
      status: 'warn',
      detail: `${facts.pinPath} names the managed binary — redundant (resolution reaches it `
        + 'without the pin) and it suppresses PATH diagnostics. Remove it.',
      reason: 'runtime_pin_redundant',
      fixable: true,
      fixId: 'runtime-pin-redundant',
      fixData: { pinPath: facts.pinPath, managedBinary: facts.managedBinary },
    };
  }

  if (!pinTargetExists) {
    return {
      name: 'Runtime pin',
      status: 'fail',
      detail: `points at ${facts.pin}, which does not exist — the pin wins over every fallback, `
        + 'so repoint it or remove it.',
      reason: 'runtime_pin_target_absent',
      fixable: false,
    };
  }

  return { name: 'Runtime pin', status: 'ok', detail: `${facts.pin} (override)`, reason: 'runtime_pin_override', fixable: false };
}

/** {@link classifyRuntimePin} bound to the live install layout. */
export async function checkRuntimePin(): Promise<DoctorCheck | null> {
  try {
    const { gatherFacts } = await import('../runtime/binary-resolution.js');
    const facts = gatherFacts({ kind: 'machine' });
    return classifyRuntimePin({
      facts,
      pinTargetExists: facts.pin !== null && fs.existsSync(facts.pin),
    });
  } catch {
    return null;
  }
}

/** The installation record and running binary share one provenance projection. */
export function checkInstallation(mycoHome: string): DoctorCheck {
  const installation = readInstallation(mycoHome);
  return { name: 'Installation', status: installation.status,
    detail: installation.detail, fixable: false };
}

/** The last automatic attempt, including refusals and failures. */
export function checkAutomaticUpdate(mycoHome: string): DoctorCheck {
  if (isDevelopmentVersion(getPluginVersion())) return {
    name: 'Automatic update', status: 'ok', fixable: false, detail: `Skipped: ${SOURCE_BUILD_REASON}`,
  };
  const preference = readAutomaticUpdatePreference(mycoHome);
  if (preference.error !== undefined) return {
    name: 'Automatic update', status: 'warn', fixable: false,
    detail: `on (default); could not read the automatic update setting: ${preference.error}`,
  };
  const channel = readUpdateChannelPreference(mycoHome);
  if (channel.error !== undefined) return {
    name: 'Automatic update', status: 'warn', fixable: false,
    detail: `using the install marker’s channel; could not read the release channel setting: ${channel.error}`,
  };
  const offDetail = 'off; run myco update --automatic on to turn automatic updates on';
  const unreadableCheck = (detail: string): DoctorCheck => ({
    name: 'Automatic update', status: 'warn', fixable: false,
    detail: `${preference.enabled ? '' : `${offDetail}; `}${detail}`,
  });
  let state: ReturnType<typeof readAutomaticUpdate>;
  try { state = readAutomaticUpdate(mycoHome); }
  catch (error) {
    return unreadableCheck(`could not read the last check: ${error instanceof Error ? error.message : String(error)}`);
  }
  const provision = state?.lastOutcome.kind === 'adopted' ? readProvisionRecord(mycoHome) : null;
  const looked = state?.lastOutcome.version;
  // What this home has installed, whichever build runs the doctor; a source run stands for its own.
  let installed: string | undefined;
  if (looked !== undefined && selfExec().args.length > 0) installed = getPluginVersion();
  else if (looked !== undefined) {
    try {
      const live = installedBinaryPath(mycoHome);
      if (fs.existsSync(live)) installed = readBinaryVersion(live, LIVE_MEMBER_VERSION_TIMEOUT_MS);
    } catch (error) {
      return unreadableCheck(`could not check the currently installed Myco version: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const setupVersion = selfExec().args.length === 0 ? installed ?? looked : looked;
  const setupPending = provision !== null && provision.version !== setupVersion;
  const setupFailed = state?.lastOutcome.kind === 'adopted' && state.lastOutcome.reason !== undefined && provision?.version !== setupVersion;
  const refreshHint = '; agents still need refreshing. Run myco member provision --refresh';
  if (!preference.enabled) return {
    name: 'Automatic update', status: setupFailed || setupPending ? 'warn' : 'ok', fixable: false,
    detail: `${offDetail}${setupFailed || setupPending ? refreshHint : ''}`,
  };
  const outcome = state?.lastOutcome.kind === 'adopted' && !setupFailed && state.lastOutcome.reason !== undefined
    ? { kind: 'adopted' as const, version: state.lastOutcome.version, reason: 'agent setup has since been checked; see individual agent status' } : state?.lastOutcome;
  // A runner's update, or one made by hand from a package, installs a version the last check does not know of.
  const since = installed === undefined || installed === looked ? '' : `; ${installed} is installed now`;
  return {
    name: 'Automatic update', fixable: false,
    status: state === null ? 'info' : setupFailed || setupPending || ['failed', 'rolled-back'].includes(state.lastOutcome.kind) ? 'warn' : 'ok',
    detail: state === null ? 'not checked yet; the next helper pass with enough time checks for an update'
      : `${new Date(state.lastAttemptAt).toISOString()}: ${automaticUpdateWords(outcome ?? state.lastOutcome)}${since}${setupPending ? refreshHint : ''}`,
  };
}
