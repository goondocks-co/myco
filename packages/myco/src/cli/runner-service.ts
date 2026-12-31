import { servicePath, windowsFolders } from '../runtime/service-arguments.js';
import { legacyRunnerTask, stopService } from '../server/service.js';
import { resolveHomeDir, resolveMycoHome } from '../paths/home.js';
import path from 'node:path';
import { listDeploymentMemberships } from '@myco/member/registry.js';
import { codexInstallationRefusal } from '@goondocks/myco-shared/setup-guidance';
import { isLiveRunner, listRunnerRecords, readRunnerRecord, removeRunnerRecord, runnerDir, withRunnerLock } from '../runner/runner-registry.js';
import { removeRunnerLogins } from '../runner/runner-logins.js';
import { queueRunnerTaskRefresh, readRunnerUpdateState } from '../runner/update.js';
import { holdWorkerInstance, unclassifiedWorkerHolders, workerHolder, workerLockDir } from '../runner/instance.js';
import { RUNNER_REMOVED_CODE } from '@goondocks/myco-shared/member-protocol';
import type { Outcome } from '../member/transport.js';
import { rotateRunnerCredential } from '../runner/runner-rotation.js';
import { servedSchema } from '../runner/loop.js';
import { runnerAheadWords, serverTarget } from '@goondocks/myco-shared/server-update';
import { contactRunner, parseContact, type RunnerMetadata } from '../runner/runner-routes.js';
import { listWorkerUnits, harnessDirectories, installWorkerService, uninstallWorkerService, workerServiceSpec, workerServiceStatus, type WorkerServiceTarget } from '../runner/service.js';
import { credentialFile, harnessById } from '@myco/runner/harnesses.js';
import { CODEX_HOME_NAME, runnerHarnessPreflight, type RunnerHarnessPreflight } from '@myco/runner/detect.js';
import { ServicePathUnsupported, ServicePlatformUnsupported, ServiceStopFailed } from '../server/service.js';
import { binaryRefusal, executorServiceTarget, describeWorkerService, executionDeploymentUrls, workerServiceWords, type WorkerServiceDeps } from './worker-service.js';
import { RUNNER_ADDRESS_RULE, runnerRemovalWords, runnerServerUrl, type RunnerCliDeps } from './runner-deps.js';
import { parseFlags } from './flags.js';
import { activeRunnerSupports, runnerUpdater, type RunnerUpdateCliDeps } from './runner-update.js';

export type RunnerServiceDeps = RunnerCliDeps & WorkerServiceDeps & { silentAbsentUninstall?: boolean; renew?: boolean; detect?: NonNullable<Parameters<typeof runnerHarnessPreflight>[2]>['detect'] };
const STALLED_CONTACT_MS = 2 * 60_000;
const contactStalled = (at: number | undefined, now: number): boolean => at !== undefined
  && now - at > STALLED_CONTACT_MS;

export const LEGACY_WORKER_WORDS = 'retired legacy worker';
function retainedRegistrationReason(answer: Outcome | null): string {
  switch (answer?.class) {
    case undefined: return 'registration is still pending';
    case 'route_missing': return 'no Myco server answers at this address';
    case 'unauthorized': return "the server does not accept this runner's sign-in";
    case 'retry': return answer.status === undefined ? 'the server could not be reached' : 'the server did not answer successfully';
    case 'slow': return 'the server took too long to answer';
    case 'protocol': return 'the server and this runner speak different versions of Myco';
    case 'deferred': return 'the connection check was deferred';
    case 'acked':
    case 'parked':
    case 'refused':
    case 'reslice': return 'the server declined to check this runner';
  }
}

export interface LegacyExecutor {
  serverUrl: string | null;
  mycoHome: string | null;
  unitLabel: string | null;
  unitFile: string | null;
  installed: boolean;
  servingPid: number | null;
  retire: { argv: string[]; env: { MYCO_HOME: string } } | null;
}

/** Read-only executor observations; an unreadable owner has no executable retirement instruction. */
export async function legacyExecutors(deps: WorkerServiceDeps = {}): Promise<LegacyExecutor[]> {
  const mycoHome = deps.mycoHome ?? resolveMycoHome();
  const lockDir = deps.lockDir ?? workerLockDir(deps.home);
  const executors: LegacyExecutor[] = [];
  for (const unit of listWorkerUnits(deps.home ?? resolveHomeDir(), deps.platform)) {
    const aliases = unit.serverUrl === null || unit.mycoHome === null ? []
      : await executionDeploymentUrls(unit.serverUrl, { ...deps, mycoHome: unit.mycoHome });
    const serving = aliases.map((alias) => workerHolder(lockDir, alias)).find((holder) => holder !== null);
    executors.push({
      serverUrl: unit.serverUrl, mycoHome: unit.mycoHome, unitLabel: unit.spec.unit.label, unitFile: unit.unitFile, installed: true,
      servingPid: serving?.pid ?? null,
      retire: unit.mycoHome === null || unit.serverUrl === null ? null
        : { argv: ['myco', 'worker', 'uninstall', '--server', unit.serverUrl], env: { MYCO_HOME: unit.mycoHome } },
    });
  }
  const unknown = unclassifiedWorkerHolders(lockDir);
  const urls = new Set([...listDeploymentMemberships(mycoHome), ...listRunnerRecords(mycoHome)].map((record) => record.serverUrl));
  for (const serverUrl of urls) {
    if (executors.some((executor) => executor.mycoHome === mycoHome && executor.serverUrl === serverUrl)) continue;
    for (const alias of await executionDeploymentUrls(serverUrl, { ...deps, mycoHome })) {
      const state = describeWorkerService(alias, { ...deps, mycoHome });
      if (state?.serving == null || !unknown.some((holder) => holder.pid === state.serving!.pid)
        || executors.some((executor) => executor.servingPid === state.serving!.pid)) continue;
      executors.push({ serverUrl, mycoHome, unitLabel: null, unitFile: null, installed: false, servingPid: state.serving.pid, retire: null });
    }
  }
  for (const holder of unknown) {
    if (!executors.some((executor) => executor.servingPid === holder.pid)) {
      executors.push({ serverUrl: null, mycoHome: null, unitLabel: null, unitFile: null, installed: false, servingPid: holder.pid, retire: null });
    }
  }
  return executors;
}

/** Every legacy unit names its owning home and its explicit retirement command. */
export async function legacyWorkerInventory(deps: RunnerServiceDeps): Promise<string[]> {
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  return (await legacyExecutors(deps)).map((unit) =>
    !unit.installed
      ? `stop the foreground executor in its owning terminal (process ${(unit.servingPid ?? 0) > 0 ? unit.servingPid : 'unknown'}); its Deployment identity is unverified`
      : unit.retire === null
      ? `${LEGACY_WORKER_WORDS}: unit ${unit.unitFile} has unreadable ownership; inspect its owning home before retiring it`
      : `${unit.serverUrl}: ${LEGACY_WORKER_WORDS}; owning MYCO_HOME=${quote(unit.retire.env.MYCO_HOME)}; retire with \`MYCO_HOME=${quote(unit.retire.env.MYCO_HOME)} ${unit.retire.argv.map((arg, index) => index === unit.retire!.argv.length - 1 ? quote(arg) : arg).join(' ')}\``);
}

/** A preview uses precisely the PATH written to the service unit. */
export async function preflightRunnerService(target: WorkerServiceTarget, harnessDirs: readonly string[], deps: RunnerServiceDeps = {}): Promise<RunnerHarnessPreflight | null> {
  const spec = workerServiceSpec(target, harnessDirs);
  const runDir = path.join(runnerDir(target.serverUrl, target.mycoHome), 'runs');
  const pathEnv = (target.platform ?? process.platform) === 'win32'
    ? servicePath(windowsFolders(spec.pathEnv)) : spec.pathEnv;
  try {
    return await runnerHarnessPreflight({ ...process.env, HOME: target.home, MYCO_HOME: target.mycoHome, PATH: pathEnv }, {
      home: target.home, mycoHome: target.mycoHome, runDir, codexHome: path.join(runDir, CODEX_HOME_NAME),
      codexLogin: credentialFile(harnessById('codex')!, { ...process.env, HOME: target.home }),
    }, deps);
  } catch (error) {
    (deps.stdout ?? console.log)(`  codex: preview unavailable (${error instanceof Error ? error.message : String(error)})`);
    return null;
  }
}

/** The shared contact path can observe authority without creating or rotating a credential. */
export async function runnerServiceContact(serverUrl: string, deps: RunnerServiceDeps = {}, metadata: RunnerMetadata = {}) {
  const mycoHome = deps.mycoHome ?? resolveMycoHome();
  const record = readRunnerRecord(serverUrl, mycoHome);
  if (!isLiveRunner(record)) throw new Error(`not enrolled with ${serverUrl}; run \`myco runner register ${serverUrl}\``);
  const renew = async (force: boolean) => {
    const report = await rotateRunnerCredential(serverUrl, { ...deps, mycoHome, force });
    if (report.detail !== undefined && report.status !== 'too-early') deps.stdout?.(`credential rotation ${report.status}: ${report.detail}`);
    return report;
  };
  const before = deps.renew === false ? undefined : await renew(false);
  if (before?.status === RUNNER_REMOVED_CODE) return { class: 'unauthorized', status: 401, runnerRemoved: before.runnerRemoved } as const;
  const contact = () => contactRunner(serverUrl, readRunnerRecord(serverUrl, mycoHome)?.token ?? record.token, metadata, deps.fetch, mycoHome);
  let answer = await contact();
  if (deps.renew !== false && answer.class === 'unauthorized' && answer.runnerRemoved === undefined) {
    const after = await renew(true);
    if (after.status === RUNNER_REMOVED_CODE) return { class: 'unauthorized', status: 401, runnerRemoved: after.runnerRemoved } as const;
    if (after.status === 'refreshed') answer = await contact();
  }
  return answer;
}

/** Legacy units cannot prove their Deployment identity across origins; explicit retirement precedes runner execution. */
export async function runnerExecutionRefusal(deps: RunnerServiceDeps): Promise<string | null> {
  const commands = await legacyWorkerInventory(deps);
  if (commands.length === 0) return null;
  return `${LEGACY_WORKER_WORDS} or unclassified executor remains on this machine. Its identity across origin aliases is unverified; stop and remove the retired service in its owning home: ${commands.join('; ')}. No service changed.`;
}

/** A local service operation always names a runner record, never a membership or a project. */
export async function runRunnerService(verb: 'install' | 'status' | 'doctor' | 'uninstall', args: readonly string[], deps: RunnerUpdateCliDeps = {}): Promise<boolean> {
  const out = deps.stdout ?? console.log;
  const err = deps.stderr ?? console.error;
  const fail = (line: string): false => { err(`myco runner ${verb}: ${line}`); return false; };
  const { flags } = parseFlags([...args]);
  const mycoHome = deps.mycoHome ?? resolveMycoHome();
  const named = flags.get('server');
  const server = named === undefined ? undefined : runnerServerUrl(named);
  if (named !== undefined && (named === 'true' || server === null)) return fail(RUNNER_ADDRESS_RULE);
  const records = listRunnerRecords(mycoHome);
  if (verb === 'status' || verb === 'doctor') (await legacyWorkerInventory(deps)).forEach(line => out(line));
  const urls = server === undefined ? records.map((record) => record.serverUrl) : [server!];
  if (urls.length === 0) return fail('no runner registration in this home; run `myco runner register <host>` first');
  if (verb === 'install' && urls.length > 1) return fail('registered with multiple Deployments; name one with --server <url>');
  let ok = true;
  for (const url of urls) {
    const record = readRunnerRecord(url, mycoHome);
    const scoped = { ...deps, mycoHome };
    const target = executorServiceTarget(url, scoped, 'runner');
    const options = { ...(deps.runner === undefined ? {} : { runner: deps.runner }), ...(deps.lockDir === undefined ? {} : { lockDir: deps.lockDir }) };
    try {
      if (verb === 'uninstall') {
        const result = await withRunnerLock(url, async lock => {
          const held = readRunnerRecord(url, mycoHome);
          const answer = isLiveRunner(held) ? await contactRunner(url, held.token, {}, deps.fetch, mycoHome) : null;
          const removed = answer?.class === 'unauthorized' && answer.runnerRemoved !== undefined;
          const service = uninstallWorkerService(target, options);
          const serviceWords = service.removed ? 'runner service stopped and removed' : 'no runner service was installed';
          if (removed) {
            removeRunnerLogins(runnerDir(url, mycoHome));
            removeRunnerRecord(lock);
            out(`${url}: ${serviceWords}. Cleared the local runner registration and its credential. Register again with \`myco runner register ${url}\`.`);
          } else if (service.removed || !deps.silentAbsentUninstall) {
            const registration = held === null ? '' : answer?.class === 'acked'
              ? ` The runner is still registered. Remove this machine as a runner on the dashboard, then run \`myco runner uninstall --server ${url}\` again to clear its local registration.`
              : ` Kept the local registration because ${retainedRegistrationReason(answer)}.`;
            out(`${url}: ${serviceWords}.${registration}`);
          }
        }, mycoHome);
        if (!result.held) ok = fail(`${url}: another process is changing the runner registration. Try again shortly.`);
        continue;
      }
      if (verb === 'install') {
        if (!isLiveRunner(record)) { ok = fail(`not enrolled with ${url}; run \`myco runner register ${url}\``); continue; }
        const legacyRefusal = await runnerExecutionRefusal(scoped);
        if (legacyRefusal !== null) { ok = fail(legacyRefusal); continue; }
        const unusable = binaryRefusal(target);
        if (unusable !== null) { ok = fail(unusable); continue; }
        const aliases = await executionDeploymentUrls(url, scoped);
        const legacy = aliases.map((alias) => describeWorkerService(alias, scoped));
        if (legacy.some((state) => state?.installed === true) || (!workerServiceStatus(target, options).installed && legacy.some((state) => state?.serving != null))) {
          ok = fail(`${LEGACY_WORKER_WORDS} or another executor already serves ${url}; remove the retired service with \`myco worker uninstall --server ${url}\`. No service changed.`); continue;
        }
        const harnessDirs = (deps.harnessDirs ?? harnessDirectories)();
        out('  Coding agents (preview in the service PATH; confirmed by its acknowledged offer):');
        const preview = await preflightRunnerService(target, harnessDirs, deps);
        if (preview !== null) for (const harness of preview.harnesses) {
          out(`  ${harness.id}: ${harness.id === 'codex' && !preview.codex.ok ? codexInstallationRefusal(preview.codex.directory, preview.codex.rule)
            : harness.installationRefusal ?? (!harness.installed ? 'not installed' : harness.authenticated ? 'signed in' : 'not signed in')}`);
        }
        const installing = await withRunnerLock(url, async lock => {
          const current = readRunnerRecord(url, lock.mycoHome);
          if (!isLiveRunner(current) || current.runnerId !== record.runnerId) { fail(`the runner registration for ${url} changed. Run status and try again.`); return null; }
          const contact = current.removed === true ? null : await contactRunner(url, current.token, {}, deps.fetch, mycoHome);
          const removal = contact?.class === 'unauthorized' ? contact.runnerRemoved : undefined;
          if (current.removed === true || removal !== undefined) { fail(runnerRemovalWords(url, removal?.at)); return null; }
          const spec = workerServiceSpec(target, harnessDirs);
          if (legacyRunnerTask(spec, { platform: target.platform, ...options })) {
            const lockDir = deps.lockDir ?? workerLockDir(target.home);
            const instance = holdWorkerInstance(lockDir, aliases, current.deploymentId);
            if (!instance.held) {
              if (!activeRunnerSupports(mycoHome, url, lockDir, instance.holder?.pid, 'taskRefresh')) {
                fail(url + ': Windows task change refused. Runner PID ' + (instance.holder?.pid ?? 'unknown') +
                  ' has not confirmed support. Update the installed runner, wait for its first idle check, then retry myco runner install --server ' + url + '.');
                return null;
              }
              queueRunnerTaskRefresh(mycoHome, url);
              out(url + ': Windows task change queued. The runner will restart between runs.');
              return 'queued' as const;
            }
            try { return installWorkerService(target, harnessDirs, options); }
            finally { instance.release(); }
          }
          if (contactStalled(current.lastContactAt, (deps.now ?? Date.now)()) && workerServiceStatus(target, options).running) {
            out(`${url}: restarting stalled runner service.`);
            stopService(workerServiceSpec(target, []), { platform: target.platform, ...options });
            if (workerServiceStatus(target, options).running) throw new ServiceStopFailed('runner service did not stop');
          }
          return installWorkerService(target, harnessDirs, options);
        }, mycoHome);
        if (!installing.held) { ok = fail(`${url}: another process is changing the runner registration. Try again shortly.`); continue; }
        const installed = installing.value;
        if (installed === null) { ok = false; continue; }
        if (installed === 'queued') continue;
        const state = workerServiceStatus(target, options);
        if (!installed.loaded || !state.installed || !state.loaded || !state.running) {
          ok = fail(`the runner service is written but is not running (${state.detail ?? installed.detail ?? 'check its logs'}); run \`myco runner doctor --server ${url}\``); continue;
        }
        out(`${url}: runner service ${installed.changed ? 'installed and started' : 'already running'}. Logs: ${state.outLog}`);
        if (!installed.changed && installed.detail) out(`${url}: ${installed.detail}`);
        continue;
      }
      const update = runnerUpdater(url, scoped, line => out(`  ${line}`));
      const updateStatus = update.statusPayload();
      const answer = isLiveRunner(record)
        ? await runnerServiceContact(url, { ...scoped, ...(record.removed === true ? { renew: false } : {}), stdout: (line) => out(`  ${line}`) }, { update: updateStatus })
        : null;
      const removed = answer?.class === 'unauthorized' ? answer.runnerRemoved : undefined;
      if (removed !== undefined || record?.removed === true) {
        out(`${url}: ${runnerRemovalWords(url, removed?.at)}`);
      } else {
        out(`${url}: ${isLiveRunner(record) ? `registered runner ${record.name} (${record.runnerId})` : record === null ? `not registered; run \`myco runner register ${url}\`` : 'registration pending'}`);
      }
      out(`  version: ${updateStatus.currentVersion}; channel: ${updateStatus.channel ?? 'unavailable'}`);
      out(`  last update check: ${updateStatus.lastCheckAt === null ? 'never' : new Date(updateStatus.lastCheckAt).toISOString()}`);
      const queued = readRunnerUpdateState(mycoHome).requests?.[url];
      if (queued) out(`  update requested at ${new Date(queued.requestedAt).toISOString()}: waiting for the runner to check between jobs`);
      const follows = update.follows();
      if (follows !== undefined) out(`  updates by itself up to: ${follows.release}, which ${follows.url} runs`);
      const lastUpdate = updateStatus.lastResult;
      out(`  last update result: ${lastUpdate === undefined ? 'none' : `${lastUpdate.result}: ${lastUpdate.fromVersion} → ${lastUpdate.toVersion}${lastUpdate.reason === undefined ? '' : ` (${lastUpdate.reason})`}`}`);
      const state = workerServiceStatus(target, options);
      const stalled = removed === undefined && record?.removed !== true && state.running && contactStalled(record?.lastContactAt, (deps.now ?? Date.now)());
      const updating = state.running && update.hasLiveDownload();
      const service = updating ? `updating (${updateStatus.updateState?.reason ?? 'applying release'})` : stalled ? `stalled since ${new Date(record!.lastContactAt!).toISOString()}; restart it with myco runner install --server ${url}` : !state.installed ? 'not installed' : state.unread ? 'installed; whether it runs is not known' : !state.loaded ? 'installed, not loaded' : !state.running ? 'installed, not running' : 'running at login';
      out(`  runner service: ${service}${state.detail === undefined ? '' : ` (${state.detail})`}`);
      const blocked = await runnerExecutionRefusal(scoped);
      if (blocked !== null) out(`  execution refused: ${blocked}`);
      const legacy = describeWorkerService(url, scoped);
      if (legacy?.installed === true) out(`  ${LEGACY_WORKER_WORDS}: ${workerServiceWords(legacy).line}`);
      const offer = record?.lastOffer;
      out(offer === undefined
        ? '  harnesses offered: unknown (no acknowledged service offer); observation time: unknown'
        : `  harnesses offered: ${offer.offered.join(', ') || 'none'}; withheld: ${offer.withheld.join(', ') || 'none'}; observed: ${new Date(offer.observedAt).toISOString()}`);
      out(`  last contact: ${record?.lastContactAt === undefined ? 'never recorded by the service' : new Date(record.lastContactAt).toISOString()}`);
      if (removed !== undefined || record?.removed === true || answer === null) { ok = false; continue; }
      if (answer.class === 'acked') {
        const contact = parseContact(answer.body);
        if (contact === null) { ok = fail('unreadable contact response'); continue; }
        const runner = answer.body.runner as { state?: unknown } | undefined;
        out(`  Deployment state: ${String(runner?.state ?? 'unknown')}`);
        // An answer that names no schema decides nothing here: the running service judges it by what else the server offers.
        if (!servedSchema({ body: answer.body, executionProfile: true }).claims) {
          ok = fail(runnerAheadWords(serverTarget(answer.body.target)));
        }
      } else {
        out(`  contact refused or unavailable: ${answer.class}${'code' in answer ? ` (${answer.code})` : ''}${'detail' in answer ? `: ${answer.detail}` : ''}; no member credential is used`);
        ok = false;
      }
    } catch (error) {
      if (!(error instanceof ServicePathUnsupported || error instanceof ServicePlatformUnsupported || error instanceof ServiceStopFailed)) throw error;
      ok = fail(error.message);
    }
  }
  return ok;
}
