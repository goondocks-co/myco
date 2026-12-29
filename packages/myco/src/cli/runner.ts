import { kickOperator } from '../upgrade/operator-kick.js';
import { runnerCheckIn } from '../member/machine-check-in.js';
/**
 * `myco runner` — register this machine as a runner of a Deployment and drive
 * the Deployment's queued runs on its harnesses.
 *
 * A runner has its own bearer and nothing else of Myco: no membership, no
 * vault, no capture. Runner services use this home’s runner record; capture and agent settings
 * remain independent.
 */
import path from 'node:path';
import semver from 'semver';
import { runnerAheadWords } from '@goondocks/myco-shared/server-update';
import { RELEASE_CHANNELS, type ReleaseChannel } from '../constants/update.js';
import { resolveMycoHome } from '../paths/home.js';
import { keepMachineAwake } from '../runner/keep-awake.js';
import { CLAIM_IDLE_POLL_MS, runWorker } from '../runner/loop.js';
import { RUNNER_LOGINS_DIRNAME } from '../runner/runner-logins.js';
import { sameProgram } from '../runner/program.js';
import { getPluginVersion } from '../version.js';
import { workerLogLine } from '../runner/log.js';
import { workerHolder, workerLockDir } from '../runner/instance.js';
import { isLiveRunner, listRunnerRecords, readRunnerRecord, recordRunnerContact, rememberRunnerRemoval, runnerDir, runnerRunRoot } from '../runner/runner-registry.js';
import { rotateRunnerCredential, runnerRenewer } from '../runner/runner-rotation.js';
import { retiredRunnerHarnessNotices } from '@goondocks/myco-shared/runner-fleet';
import { RUNNER_REMOVED_CODE } from '@goondocks/myco-shared/member-protocol';
import { harnessesNamed, parseFlags } from './flags.js';
import { RUNNER_ADDRESS_RULE, runnerRemovalWords, runnerServerUrl } from './runner-deps.js';
import { registerRunner } from './runner-register.js';
import { runRunnerService, runnerExecutionRefusal } from './runner-service.js';
import { restService } from '../server/service.js';
import { workerServiceSpec } from '../runner/service.js';
import { executionDeploymentUrls, executorServiceTarget } from './worker-service.js';
import type { DetachedSpawn } from '../runtime/spawn-detached.js';
import { runnerUpdater, updateRunner, type RunnerUpdateCliDeps } from './runner-update.js';
import { runRunnerUpdateHelper } from '../runner/update-helper.js';

export const RUNNER_HELP = `myco runner — run a Deployment's queued tasks on this machine's harnesses

Usage:
  myco runner register <host> [--name <name>] [--replace]
                                  Register this machine as a runner of the Deployment.
  myco runner run [--server <url>] [--once] [--harness <id>]...
                                  Claim and drive the Deployment's runs in this terminal.
  myco runner rotate [--server <url>]
                                  Rotate this runner's credential now.
  myco runner update [--check | --now] [--server <url>] [--channel <alpha|beta|stable>] [--target-version <version>] [--ahead-of-server]
                                  Update once the running job has finished. --now stops that job and
                                  updates at once; the job starts again by itself after the update.
  myco runner status [--server <url>]
                                  Show registration, service, contact and harnesses.
  myco runner doctor [--server <url>]
                                  Diagnose registration and service refusals.
  myco runner install [--server <url>]
                                  Start this enrolled runner as a per-user service.
  myco runner uninstall [--server <url>]
                                  Remove the service and clear the local registration after dashboard removal.

register prints a link and a code. Open the link on a machine signed in to the
dashboard, check the code and the runner's name, and approve. This terminal
waits for approval; no browser is opened here, so it works over SSH. A bare
host defaults to HTTPS. A name another runner has is refused. --replace requests
new access for an existing runner; on its own machine it needs no --name.
After dashboard removal, run uninstall before registering again.

By itself a runner updates no further than the release its server runs, and
follows once the server is updated. --ahead-of-server goes further: the runner
cannot take work if it needs a newer data format than the server uses.

A runner holds its own credential, separate from any member's. An administrator
chooses its agents and the login each one uses on the dashboard, under
Settings → Agents. --server defaults to the only Deployment this machine is
registered with. One runner or worker serves a Deployment per machine: a second
one waits until the first stops.
`;

const STEPS_DIRNAME = 'steps';
const DIAGNOSTICS_DIRNAME = 'diagnostics';
const SERVER_NEEDED = '--server needs the Deployment\'s address';

interface RunnerRunDeps extends RunnerUpdateCliDeps {
  spawnOperator?: DetachedSpawn;
  /** Stops a running runner; defaults to SIGINT and SIGTERM. */
  signal?: AbortSignal;
}

const instant = (at: number | undefined): string => (at === undefined ? 'unknown' : new Date(at).toISOString());

/** The Deployment a verb acts on: the one named, else the only one this home is registered with. */
function resolveServer(flags: Map<string, string>, mycoHome: string): { serverUrl: string } | { error: string } {
  const named = flags.get('server');
  if (named === 'true') return { error: SERVER_NEEDED };
  if (named !== undefined) {
    const serverUrl = runnerServerUrl(named);
    return serverUrl === null ? { error: RUNNER_ADDRESS_RULE } : { serverUrl };
  }
  const held = listRunnerRecords(mycoHome).filter(isLiveRunner);
  if (held.length === 1) return { serverUrl: held[0]!.serverUrl };
  if (held.length === 0) return { error: 'this machine is registered with no Deployment; run `myco runner register <host>` first' };
  return { error: `this machine is registered with ${held.length} Deployments; name one with --server (${held.map((r) => r.serverUrl).join(', ')})` };
}

/** The runner's current bearer, read afresh on every request so a rotation is followed. */
function tokenReader(serverUrl: string, mycoHome: string, runnerId: string, log: (line: string) => void): () => string | null {
  return () => {
    try {
      const current = readRunnerRecord(serverUrl, mycoHome);
      return current?.runnerId === runnerId && current.removed !== true ? current.token ?? null : null;
    } catch (error) {
      log(`cannot read this runner's record: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };
}

async function runVerb(args: readonly string[], deps: RunnerRunDeps): Promise<boolean> {
  const err = deps.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  const fail = (line: string): boolean => { err(`myco runner run: ${line}`); return false; };
  const { flags } = parseFlags([...args]);
  const only = harnessesNamed(args);
  const retired = retiredRunnerHarnessNotices(only.map(id => ({ id })));
  if (retired.length > 0) return fail(`${retired.join(' ')} Choose a supported --harness or omit --harness to use any supported agent.`);
  const mycoHome = deps.mycoHome ?? resolveMycoHome();
  const target = resolveServer(flags, mycoHome);
  if ('error' in target) return fail(target.error);
  const { serverUrl } = target;
  const record = readRunnerRecord(serverUrl, mycoHome);
  if (!isLiveRunner(record)) return fail(`this machine is not registered with ${serverUrl}; run \`myco runner register ${serverUrl}\``);

  if (record.removed === true) {
    (deps.stdout ?? console.log)(runnerRemovalWords(serverUrl));
    restService(workerServiceSpec(executorServiceTarget(serverUrl, { ...deps, mycoHome }, 'runner'), []), { platform: deps.platform, runner: deps.runner });
    return true;
  }

  const legacyRefusal = await runnerExecutionRefusal(deps);
  if (legacyRefusal !== null) return fail(legacyRefusal);

  const log = (line: string): void => { (deps.stdout ?? console.log)(workerLogLine(line)); };
  let contactBusyLogged = false;
  let offerBusyLogged = false;
  const dir = runnerDir(serverUrl, mycoHome);
  const updater = runnerUpdater(serverUrl, { ...deps, mycoHome, binaryPath: deps.binaryPath ?? process.execPath }, log, true);
  kickOperator(mycoHome, 'recover');
  updater.startup();
  const stopping = deps.signal === undefined ? new AbortController() : null;
  const stopSignal = deps.signal ?? stopping!.signal;
  if (stopping !== null) for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { stopping.abort(); });

  const instanceLockDir = deps.lockDir ?? workerLockDir(deps.home);
  const hearServerUpdate = (body: Record<string, unknown>) => {
    if (body.serverUpdatePending === true || body.serverLookAsked === true) kickOperator(mycoHome, 'hint', serverUrl, deps.spawnOperator);
  };
  const checkIn = runnerCheckIn(serverUrl, mycoHome, { fetch: deps.fetch, now: deps.now });
  const outcome = await runWorker({
    serverUrl,
    clock: deps.now,
    token: tokenReader(serverUrl, mycoHome, record.runnerId, log),
    renew: runnerRenewer(serverUrl, { mycoHome, fetch: deps.fetch, now: deps.now, notify: log }),
    detection: { credentialBytes: false },
    lockDir: instanceLockDir,
    reportHome: mycoHome,
    deploymentId: record.deploymentId,
    deploymentUrls: await executionDeploymentUrls(serverUrl, { ...deps, mycoHome }),
    stillCurrent: sameProgram(deps.binaryPath ?? process.execPath, undefined, undefined, log),
    contactBody: () => ({ version: deps.version ?? getPluginVersion(), os: process.platform, update: updater.contactPayload() }),
    beforeContact: () => kickOperator(mycoHome, 'daily', undefined, deps.spawnOperator),
    onContact: async (body, takesWork) => {
      const runner = body.runner as { id: string; deploymentId: string; name?: string };
      if (runner.id !== record.runnerId) throw new Error('authenticated contact names a different runner');
      if (!await recordRunnerContact(serverUrl, { runnerId: runner.id, deploymentId: runner.deploymentId, name: runner.name }, (deps.now ?? Date.now)(), mycoHome)) {
        if (!contactBusyLogged) log('runner record busy; contact timestamp was not saved');
        contactBusyLogged = true;
      } else contactBusyLogged = false;
      updater.onContact(body, takesWork);
      updater.acknowledgeHealthy(takesWork);
      hearServerUpdate(body);
    },
    onLeaseRenewed: async (at, body) => {
      hearServerUpdate(body);
      if (!await recordRunnerContact(serverUrl, { runnerId: record.runnerId, deploymentId: record.deploymentId! }, at, mycoHome)) {
        log('runner record busy; lease contact timestamp was not saved');
      }
      return await updater.asked(body.updateRequest) ? 'stop' : undefined;
    },
    onOfferAcknowledged: async (offer, at) => {
      if (!await recordRunnerContact(serverUrl, { runnerId: record.runnerId, deploymentId: record.deploymentId! }, at, mycoHome, offer)) {
        if (!offerBusyLogged) log('runner record busy; acknowledged harness offer was not saved');
        offerBusyLogged = true;
      } else offerBusyLogged = false;
    },
    onIdle: async signal => {
      const holder = workerHolder(instanceLockDir, serverUrl);
      if (holder !== null) updater.recordRuntimeCapability(holder);
      // Before the look for an update: a release channel chosen on the dashboard decides what it finds.
      try { await checkIn(); } catch (error) { log(`could not check in for this machine: ${error instanceof Error ? error.message : String(error)}`); }
      const outcome = await updater.idle(undefined, signal);
      return outcome === 'continue' ? undefined : outcome;
    },
    onClaim: () => updater.recordClaim(),
    onClaimCompleted: () => updater.recordClaim(true),
    onClaimEnded: () => updater.endClaim(),
    runRoot: runnerRunRoot(serverUrl, mycoHome),
    stepRoot: path.join(dir, STEPS_DIRNAME),
    diagnosticRoot: path.join(dir, DIAGNOSTICS_DIRNAME),
    loginRoot: path.join(dir, RUNNER_LOGINS_DIRNAME),
    keepAwake: keepMachineAwake,
    ...(only.length === 0 ? {} : { only }),
    ...(flags.get('once') === 'true' ? { once: true } : {}),
    ...(deps.fetch === undefined ? {} : { fetchImpl: deps.fetch }),
    pollIdleMs: CLAIM_IDLE_POLL_MS,
    signal: stopSignal,
    log,
  });
  log(`drove ${outcome.driven} run${outcome.driven === 1 ? '' : 's'}`);
  if (outcome.replaced === true) return false;
  if (outcome.refused === null) return true;
  updater.recordHealthRefusal(outcome.refused, outcome.serverBehind);
  if (outcome.refused === 'protocol_version_unsupported' && await updater.idle(undefined, stopSignal) === 'restart') return false;
  if (outcome.refused === RUNNER_REMOVED_CODE) {
    log(runnerRemovalWords(serverUrl));
    if (!await rememberRunnerRemoval(serverUrl, record.runnerId, mycoHome)) log('The runner registration is busy. A later start will check with the server again.');
    return true;
  }
  if (outcome.refused === 'unauthorized' || outcome.refused === 'no_runner') {
    return fail(`${serverUrl} does not accept this runner's credential; register it afresh with \`myco runner register ${serverUrl} --replace\``);
  }
  return fail(outcome.serverBehind ? `${serverUrl}: ${runnerAheadWords(null)}` : `${serverUrl} refused this runner (${outcome.refused})`);
}

async function rotateVerb(args: readonly string[], deps: RunnerRunDeps): Promise<boolean> {
  const out = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const err = deps.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  const fail = (line: string): boolean => { err(`myco runner rotate: ${line}`); return false; };
  const { flags } = parseFlags([...args]);
  const mycoHome = deps.mycoHome ?? resolveMycoHome();
  const target = resolveServer(flags, mycoHome);
  if ('error' in target) return fail(target.error);
  const { serverUrl } = target;
  const report = await rotateRunnerCredential(serverUrl, { mycoHome, fetch: deps.fetch, now: deps.now, force: true });
  const detail = report.detail === undefined ? '' : `: ${report.detail}`;
  switch (report.status) {
    case 'refreshed':
      out(`Rotated this runner's credential for ${serverUrl}. The next rotation window opens ${instant(report.record?.refreshAfter)}.`);
      return true;
    case 'too-early':
      out(`The Deployment rotates this runner's credential from ${instant(report.record?.refreshAfter)}; nothing changed.`);
      return true;
    case 'not-due':
      out(report.detail === undefined ? 'Another process rotated this runner\'s credential first; nothing more to do.' : `Nothing changed: ${report.detail}.`);
      return true;
    case 'no-entry':
      return fail(`this machine is not registered with ${serverUrl}`);
    case 'busy':
      return fail('another myco runner process is rotating this credential; try again shortly');
    case 'retry':
      return fail(`could not reach ${serverUrl}${detail}; the same rotation is sent again next time`);
    case RUNNER_REMOVED_CODE:
      return fail(runnerRemovalWords(serverUrl, report.runnerRemoved?.at));
    case 'lineage-expired':
    case 'unauthorized':
      return fail(`${serverUrl} no longer accepts this runner${detail}; register it afresh with \`myco runner register ${serverUrl} --replace\``);
    case 'non-rotating':
    case 'protocol':
    case 'route-missing':
    case 'terminal':
      return fail(`rotation ended ${report.status}${detail}`);
  }
}

/** Run a `myco runner` verb, and report whether it succeeded. */
export async function run(args: readonly string[], deps: RunnerRunDeps = {}): Promise<boolean> {
  const [verb, ...rest] = args;
  const err = deps.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  switch (verb) {
    case '__apply-update':
      if (rest.length !== 1 || !path.isAbsolute(rest[0]!)) throw new Error('runner update helper requires one absolute handoff path');
      await runRunnerUpdateHelper(rest[0]!, deps.updateHelper);
      return true;
    case 'register': return registerRunner(rest, deps);
    case 'run': return runVerb(rest, deps);
    case 'rotate': return rotateVerb(rest, deps);
    case 'update': {
      const { flags } = parseFlags(rest);
      const mycoHome = deps.mycoHome ?? resolveMycoHome();
      const target = resolveServer(flags, mycoHome);
      if ('error' in target) { err(`myco runner update: ${target.error}`); return false; }
      const channel = flags.get('channel');
      const targetVersion = flags.get('target-version');
      if (channel !== undefined && !RELEASE_CHANNELS.includes(channel as ReleaseChannel)) { err('myco runner update: invalid channel'); return false; }
      if (targetVersion !== undefined && !semver.valid(targetVersion)) { err('myco runner update: invalid target version'); return false; }
      if (flags.has('now') && flags.has('check')) { err('myco runner update: --now and --check cannot be combined'); return false; }
      try { return await updateRunner(target.serverUrl, flags.get('check') === 'true', { ...deps, mycoHome }, {
        ...(channel === undefined ? {} : { channel: channel as ReleaseChannel }), ...(targetVersion === undefined ? {} : { targetVersion }),
        ...(flags.has('ahead-of-server') ? { aheadOfServer: true } : {}),
      }, flags.get('now') === 'true'); }
      catch (error) { err(`myco runner update: ${error instanceof Error ? error.message : String(error)}`); return false; }
    }
    case 'status':
    case 'doctor':
    case 'install':
    case 'uninstall': return runRunnerService(verb, rest, deps);
    case undefined:
    case '--help':
    case '-h':
      (deps.stdout ?? ((line) => process.stdout.write(`${line}\n`)))(RUNNER_HELP.trimEnd());
      return true;
    default:
      err(`myco runner: unknown verb ${verb}`);
      err(RUNNER_HELP.trimEnd());
      return false;
  }
}
