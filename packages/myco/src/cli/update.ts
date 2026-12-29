import { adviseEnvironmentUpgrade } from '../member/credential.js';
import { upgradeMemberTokens } from '../member/registry.js';
/** `myco update` resolves, verifies and adopts a binary within the selected channel. */

import path from 'node:path';
import { existsSync } from 'node:fs';
import semver from 'semver';
import { automaticUpdatesEnabled, readInstallMarker } from '@myco/install/marker-reader.js';
import { mayLead, serverFirst, type ServerFirstDeps } from './server-first.js';
import { validateSourceIntent } from '@myco/install/adoption.js';
import { recordInstalledUpdate, setAutomaticUpdates } from '@myco/member/automatic-update-state.js';
import { parseStrictFlags } from './args.js';
import { updateBinary, binaryUpdatePath, admitsUpdate, explicitUpdateRefusal, heldUpdateWords, resolveUpdateRelease, updateBounds, type BinaryUpdateDeps } from '../upgrade/guarded-binary.js';
import { claimSubsystem, readClaim, SYMBIONT_CONFIG_SUBSYSTEM } from '../member/subsystem-claim.js';
import { resolveMycoPackageCheck } from '../upgrade/checker.js';
import { updateBudget } from '../upgrade/update-budget.js';
import { isDefaultMycoHome, resolveMycoHome } from '../paths/home.js';
import { refreshMemberSetup, repairMemberRenewals } from '../member/refresh-setup.js';
import { personReads } from './left-behind.js';
import { refusedRenewals } from '../member/renewal-repair.js';
import { readRunnerUpdateState, recordServedRelease } from '../runner/update.js';
import { compareReleaseVersions, releaseKey } from '../../scripts/release-policy.mjs';
import { isMemberHome } from '../member/home-role.js';
import { getPluginVersion } from '../version.js';
import { olderThanServing } from '@goondocks/myco-shared/server-update-words';
import { deploymentUrl } from '../member/registry.js';
import { listRunnerRecords, listRunnerRecordsResult, isLiveRunner } from '../runner/runner-registry.js';
import { recordUpdateCheck, effectiveUpdateChannel } from '../upgrade/check-cache.js';
import { workerServiceInstalled } from '../runner/service.js';
import { executorServiceTarget } from './worker-service.js';
import { RELEASE_CHANNELS, type ReleaseChannel } from '../constants/update.js';
import { readProvisionRecord } from '@myco/member/provision-record.js';

export const UPDATE_HELP = `Usage: myco update [options] [<version>]

Update this machine's Myco on the release channel it follows, then refresh
member agent setup. On a runner, the update waits for the running job to finish,
and names it. Channel updates never downgrade.
Without an installed runner, an explicit version can step back.

A server goes before the machines that work for it. On the machine that also
keeps the server up to date, this asks whether to update the server first and
then updates this machine. Elsewhere it names the command for that machine.

A skipped release update says why; agent setup still refreshes. A refused
source install exits before refresh. A failed replacement restores the previous
version and reports the rollback.
Supports macOS, Linux and Windows.

Alias: myco upgrade

Arguments:
  <version>                    Update to this exact version (e.g. 2.0.0-alpha.3)

Options:
  --now                        On a runner: stop the running job and update at once.
                               The job starts again by itself after the update
  --check                      Report available updates only — never adopt
  --skip-binary                Keep this binary; still refresh agent setup
  --claim                      Take responsibility for this machine's agent setup
  --target-version <version>   Update to this exact version (flag form)
  --channel <alpha|beta|stable>      Update on this channel, this run only.
                               To change it for good, use the machine's page in the
                               dashboard or: myco config set update.channel <channel>
  --ahead-of-server            On a runner: update past the release its server runs.
                               Work pauses if the runner needs a newer data format
  --automatic <off|on>         Turn automatic member updates off or on; no update run
  --source-checkout <path>     Adopt this running source build from an absolute checkout
  --source-commit <commit>     Record its full 40-hex commit (requires --source-checkout)
  -h, --help                   Show this help
`;

export { effectiveUpdateChannel } from '../upgrade/check-cache.js';

export interface UpgradeDeps extends BinaryUpdateDeps, ServerFirstDeps {
  /** Inject the update-check function (for positive --check tests). */
  checkFn?: typeof resolveMycoPackageCheck;
  /** Whether the home is a member's (`member/home-role.ts`). */
  isMemberHome?: (home: string) => boolean;
  /** Refresh a member home's agent setup with the adopted binary. */
  refreshMember?: (binary: string, home: string) => Promise<void>;
  /** Ask again, with the installed binary, about renewals a member home's Deployments refused. */
  repairRenewals?: (binary: string, home: string) => Promise<void>;
  runnerRecords?: typeof listRunnerRecords;
  runRunner?: typeof import('./runner.js').run;
  runnerServiceInstalled?: (serverUrl: string, home: string) => boolean;
  automaticUpdateWaitMs?: number;
  /** The release the server at `url` answers now; undefined where it does not say. */
  serverRelease?: (url: string) => Promise<string | undefined>;
}

const SERVER_RELEASE_WAIT_MS = 3_000;
async function releaseServed(url: string, deps: UpgradeDeps): Promise<string | undefined> {
  try {
    const release = await (deps.serverRelease ?? (async of => (await import('../server/cloudflare-operator.js')).operatorRelease(of, fetch, SERVER_RELEASE_WAIT_MS)))(url);
    return release !== undefined && releaseKey(release) !== null ? release : undefined;
  } catch { return undefined; }
}

/**
 * Asks the servers that bound this machine what they run now: a runner learns that a server moved at its next contact
 * only, and until then the release it remembers would hold an update back. An older answer changes nothing: just after
 * an update a server may still give one.
 */
async function hearServers(home: string, bounds: ReturnType<typeof updateBounds>, deps: UpgradeDeps): Promise<void> {
  await Promise.all(bounds.map(async ({ url }) => {
    const now = await releaseServed(url, deps);
    if (now === undefined) return;
    // Another process may hold the state now. The runner's next contact records the same.
    try { recordServedRelease(home, url, now, true); } catch { /* as above */ }
  }));
}

function liveInstalledRunners(home: string, deps: UpgradeDeps) {
  return (deps.runnerRecords ?? listRunnerRecords)(home).filter(isLiveRunner).filter(record =>
    (deps.runnerServiceInstalled ?? ((serverUrl, mycoHome) => workerServiceInstalled(executorServiceTarget(serverUrl, { mycoHome, binaryPath: deps.mycoBinary, platform: deps.platform }, 'runner'))))(record.serverUrl, home));
}

/** Names the server update still to do on this machine; nothing where its server is known to run `installed` or newer. Null is a release still being chosen. */
async function reportDeploymentUpdate(home: string, installed: string | null, deps: UpgradeDeps, trial = false): Promise<void> {
  const [{ peekDeploymentRecord, peekDeploymentRecordPath }, { localDeploymentPresent, peekLocalPaths }] = await Promise.all([
    import('../server/cloudflare.js'), import('../server/local.js'),
  ]);
  if (localDeploymentPresent(peekLocalPaths(home))) {
    console.log(trial ? 'If the local server is down, run myco server update --target local now. Otherwise wait for the runner health check.'
      : 'To update the local server now, run myco server update --target local.');
  }
  if (existsSync(peekDeploymentRecordPath(home))) {
    const url = peekDeploymentRecord(home)?.url;
    // A record without a contact holds an update back, but proves nothing of what the server runs now.
    const contacted = url !== undefined && listRunnerRecordsResult(home).records.some(record => record.serverUrl === deploymentUrl(url) && record.lastContactAt !== undefined);
    const heard = contacted ? updateBounds(home, false, (deps.now ?? Date.now)()).find(bound => bound.url === deploymentUrl(url))?.release ?? null : null;
    const answer = url === undefined || installed === null ? undefined : await releaseServed(url, deps);
    // Just after an update a server may still answer the release before.
    const serving = answer === undefined || (heard !== null && compareReleaseVersions(answer, heard) < 0) ? heard : answer;
    if (installed !== null && serving !== null && olderThanServing(installed, serving) !== null && olderThanServing(serving, installed) !== true) return;
    console.log(trial ? 'After the runner health check, run myco server update --target cloudflare.'
      : 'To update the Cloudflare server now, run myco server update --target cloudflare.');
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function run(args: string[], deps: UpgradeDeps = {}): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(UPDATE_HELP);
    return;
  }

  // `parseStrictFlags` rejects non-flag tokens, so strip out the positional
  // <version> argument first. We use a simple scan:
  //   - Value-taking flags (--target-version, --channel) consume the next token
  //     as their value (so `['--target-version', '1.1.0']` → value is '1.1.0').
  //   - Any remaining token that doesn't start with '-' is a positional.
  //
  // We rebuild the flag-only token list and collect the first positional.
  const VALUE_FLAGS = new Set(['--target-version', '--channel', '--automatic', '--source-checkout', '--source-commit']);
  const flagOnlyArgs: string[] = [];
  let positionalVersion: string | null = null;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token.startsWith('-')) {
      flagOnlyArgs.push(token);
      if (VALUE_FLAGS.has(token)) {
        // Include the value token in flagOnlyArgs so the strict parser sees it.
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flagOnlyArgs.push(next);
          i++;
        }
      }
    } else if (positionalVersion === null) {
      positionalVersion = token;
    }
    else {
      console.error('myco update: name at most one version');
      process.exit(1);
    }
  }

  const parsed = parseStrictFlags('myco update', flagOnlyArgs, [
    { name: '--now' },
    { name: '--ahead-of-server' },
    { name: '--check' },
    { name: '--skip-binary' },
    { name: '--claim' },
    { name: '--target-version', value: 'required' },
    { name: '--channel', value: 'required' },
    { name: '--automatic', value: 'required' },
    { name: '--source-checkout', value: 'required' },
    { name: '--source-commit', value: 'required' },
    { name: '--help', aliases: ['-h'] },
  ], UPDATE_HELP);

  // --target-version wins over positional.
  const targetVersionArg = parsed.value('--target-version') ?? positionalVersion;
  const sourceCheckout = parsed.value('--source-checkout');
  const sourceCommit = parsed.value('--source-commit');
  const currentVersion = deps.currentVersion ?? getPluginVersion();
  let source: { checkout: string; commit: string } | undefined;
  if (sourceCheckout !== undefined || sourceCommit !== undefined) {
    if (sourceCheckout === undefined || sourceCommit === undefined) throw new Error('myco update: --source-checkout and --source-commit are required together');
    if (targetVersionArg !== null || ['--check', '--skip-binary', '--channel', '--automatic'].some(flag => parsed.has(flag))) {
      throw new Error('myco update: installing a source build cannot be combined with a version, --check, --skip-binary, --channel or --automatic');
    }
    validateSourceIntent(sourceCheckout, sourceCommit, currentVersion);
    source = { checkout: sourceCheckout, commit: sourceCommit };
  }
  const automatic = parsed.value('--automatic');
  if (automatic !== undefined) {
    if (automatic !== 'off' && automatic !== 'on') {
      console.error("myco update: --automatic must be 'off' or 'on'");
      process.exit(1);
    }
    if (targetVersionArg !== null || ['--channel', '--check', '--skip-binary', '--now', '--claim'].some(flag => parsed.has(flag))) {
      console.error('myco update: --automatic cannot be combined with a version or other update options');
      process.exit(1);
    }
    const home = deps.home ?? resolveMycoHome();
    setAutomaticUpdates(home, automatic === 'on', deps.automaticUpdateWaitMs);
    console.log(`Automatic updates are turned ${automatic}.`);
    if (automatic === 'off') {
      try {
        if (liveInstalledRunners(home, deps).length > 0) console.log('Installed runners still update themselves between runs within their recorded release channel.');
      } catch (error) {
        console.warn(`Could not check whether installed runners will keep updating: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return;
  }

  // Semver gate for explicit version requests.
  const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  if (targetVersionArg && !SEMVER_RE.test(targetVersionArg)) {
    console.error(
      `myco update: version must be a strict semver (e.g. 1.2.3); got '${targetVersionArg}'`,
    );
    process.exit(1);
  }

  // Validate channel arg.
  const channelArg = parsed.value('--channel');
  if (channelArg !== undefined && !RELEASE_CHANNELS.includes(channelArg as ReleaseChannel)) {
    console.error(`myco update: --channel must be 'alpha', 'beta' or 'stable'; got '${channelArg}'`);
    process.exit(1);
  }

  const isCheck = parsed.has('--check');
  if (isCheck && parsed.has('--now')) {
    console.error('myco update: --now and --check cannot be combined');
    process.exit(1);
  }
  const home = deps.home ?? resolveMycoHome();

  const followed = effectiveUpdateChannel(home);
  const channel: ReleaseChannel = (channelArg as ReleaseChannel | undefined) ?? followed;
  if (channel !== followed) console.log(`This run uses the ${channel} channel. The machine still follows ${followed}. To keep ${channel}, run \`myco config set update.channel ${channel}\`.`);
  const memberHome = () => (deps.isMemberHome ?? isMemberHome)(home);

  if (isCheck) adviseEnvironmentUpgrade();
  const refresh = async (): Promise<void> => {
    if (!memberHome()) {
      adviseEnvironmentUpgrade();
      console.log('Agents refreshed: no (this home is not a member machine).');
      return;
    }
    try {
      const owner = readClaim(SYMBIONT_CONFIG_SUBSYSTEM);
      if (owner !== null && owner.owner !== path.resolve(home)) {
        adviseEnvironmentUpgrade();
        // The peer owns agent setup; this home still owns its memberships.
        try { upgradeMemberTokens(home); }
        finally { if (refusedRenewals(home).length > 0) await (deps.repairRenewals ?? ((binary, of) => repairMemberRenewals(binary, of, personReads({}))))(binaryUpdatePath(home, deps), home); }
        console.log(`Agents refreshed: no (global agent setup is managed by ${owner.owner}).`);
        return;
      }
      const binary = binaryUpdatePath(home, deps);
      await (deps.refreshMember ?? ((installed, of) => refreshMemberSetup(installed, of, undefined, personReads({}))))(binary, home);
      const claim = readClaim(SYMBIONT_CONFIG_SUBSYSTEM);
      if (claim !== null && claim.owner !== path.resolve(home)) console.log(`Agents refreshed: no (global agent setup is managed by ${claim.owner}).`);
      else {
        const record = readProvisionRecord(home);
        if (record?.agents.length === 0) console.log('Agents refreshed: no.');
        else console.log('Agents refreshed: yes.');
      }
    } catch (error) {
      console.error(`Agents refreshed: no (${error instanceof Error ? error.message : String(error)}). Next: myco member provision --refresh`);
      process.exitCode = 1;
    }
  };

  if (!isCheck && parsed.has('--claim')) {
    const previous = readClaim(SYMBIONT_CONFIG_SUBSYSTEM);
    claimSubsystem(SYMBIONT_CONFIG_SUBSYSTEM, path.resolve(home));
    if (readClaim(SYMBIONT_CONFIG_SUBSYSTEM)?.owner !== path.resolve(home)) throw new Error('Could not take responsibility for this machine’s agent setup.');
    console.log('This Myco home now manages this machine’s agent setup.');
    if (memberHome()) {
      const { claimMemberAgents } = await import('./member.js');
      claimMemberAgents(home, previous?.owner === path.resolve(home) ? undefined : previous?.owner);
    }
  }

  const aheadOfServer = parsed.has('--ahead-of-server');
  const bounds = () => updateBounds(home, aheadOfServer, (deps.now ?? Date.now)());
  if (!source && !parsed.has('--skip-binary')) await hearServers(home, bounds(), deps);
  const runners = liveInstalledRunners(home, deps);
  // A machine with a runner takes no older release, so no server is changed for one.
  const older = runners.length > 0 && targetVersionArg !== null && semver.lt(targetVersionArg, currentVersion);
  const leads = !isCheck && !source && !older && !parsed.has('--skip-binary') && mayLead(home, bounds().map(({ url }) => url), deps);
  const step = leads ? await serverFirst(home, async () => {
    // A look that fails here is made again, and reported, by the update itself.
    try { return (await resolveUpdateRelease(targetVersionArg, channel, { ...deps, currentVersion }, bounds())).held; } catch { return undefined; }
  }, deps) : 'none';
  if (step === 'stay') return;

  const replacingSource = !source && readInstallMarker(home)?.source === 'checkout';
  if (runners.length > 0) {
    const summaries = new Set<string>();
    const runner = deps.runRunner ?? (await import('./runner.js')).run;
    if (parsed.has('--skip-binary')) console.log('Myco: binary update skipped (--skip-binary requested).');
    for (const record of parsed.has('--skip-binary') ? [] : runners) {
      const selection = [...(channelArg ? ['--channel', channelArg] : []), ...(targetVersionArg ? ['--target-version', targetVersionArg] : []),
        ...(aheadOfServer ? ['--ahead-of-server'] : [])];
      const ok = await runner(['update', '--server', record.serverUrl, ...(isCheck ? ['--check'] : []), ...(parsed.has('--now') ? ['--now'] : []), ...selection], { mycoHome: home, nowCommand: 'myco update --now', ...(step === 'updated' ? { settle: true } : {}),
        ...(source ? { sourceArtifact: { binaryPath: deps.sourceBinary ?? process.execPath, version: currentVersion, ...source } } : {}), stdout: line => {
        if (line.startsWith('Myco: ')) summaries.add(line.slice('Myco: '.length));
        else console.log(line);
      } });
      if (!ok) process.exitCode = 1;
    }
    if (summaries.size > 0) console.log(`Myco: ${[...summaries].join('; ')}`);
    const state = readRunnerUpdateState(home);
    if (isCheck) console.log('Agents refreshed: no (check only).');
    else if (state.transaction || Object.keys(state.requests ?? {}).length > 0) {
      console.log(memberHome()
        ? 'Agents refreshed: not yet (runner update pending). Agents this home set up refresh by themselves the next time one runs the new version. Next: myco runner status'
        : 'Agents refreshed: no (this home is not a member machine). Next: myco runner status');
      if (!parsed.has('--skip-binary') && step !== 'updated') await reportDeploymentUpdate(home, state.transaction?.toVersion ?? null, deps, !!state.transaction);
    } else await refresh();
    return;
  }

  // --check reports release availability and changes no binary or agent configuration.
  if (isCheck) {
    await runCheck(channel, deps, targetVersionArg, aheadOfServer);
    return;
  }

  const outcome = await updateBinary('manual', { skipBinary: parsed.has('--skip-binary'), targetVersion: targetVersionArg, ...(channelArg ? { channel } : {}), source,
    ...(aheadOfServer ? { aheadOfServer: true } : {}) }, { ...deps, home, currentVersion });
  if (outcome.kind === 'skipped') {
    console.log(`Myco: binary update skipped (${outcome.reason}).`);
    if (source) { process.exitCode = 1; return; }
  }
  else if (outcome.kind === 'failed') {
    console.error(outcome.held ? outcome.reason : `Myco: update failed (${outcome.reason}).`);
    process.exitCode = 1;
  } else if (outcome.kind === 'rolled-back') {
    console.error(`Myco: update rolled back to ${outcome.version} (${outcome.reason}).`);
    process.exitCode = 1;
  } else if (outcome.kind === 'adopted') {
    if (replacingSource) console.log('Replacing this source build with the selected channel release.');
    const change = outcome.previousVersion === undefined ? `Installed ${outcome.version}` : `from ${outcome.previousVersion} to ${outcome.version}`;
    console.log(`Myco: ${change}${source ? ' (source build)' : ` on channel ${channel}`}.`);
    if (step !== 'updated') await reportDeploymentUpdate(home, outcome.version, deps);
  } else if (replacingSource) {
    console.log(`Myco: kept source build ${outcome.version}; no eligible release on the '${channel}' channel (${outcome.reason}).`);
    console.log('Choose a release channel with `myco update --channel alpha`, `--channel beta` or `--channel stable`.');
  } else console.log(`Myco: from ${currentVersion} to ${outcome.version} on channel ${channel} (${outcome.reason}).`);
  if ('retainedPrevious' in outcome) for (const retained of outcome.retainedPrevious ?? []) console.log(`Update files were kept at ${retained.path} (${retained.reason}).`);
  for (const warning of outcome.warnings ?? []) console.log(warning);
  if (targetVersionArg !== null && outcome.kind === 'adopted' && outcome.previousVersion !== undefined
    && semver.lt(outcome.version, outcome.previousVersion) && automaticUpdatesEnabled(home) && isDefaultMycoHome(home) && memberHome()) {
    console.log('Automatic updates will move this machine forward again; run `myco update --automatic off` to stay on this version.');
  }
  await refresh();
  if (outcome.kind === 'adopted' || outcome.kind === 'already-current') {
    recordInstalledUpdate(home, outcome.kind === 'already-current'
      ? { kind: 'already-current', version: outcome.version, reason: outcome.reason }
      : { kind: 'adopted', version: outcome.version }, deps.automaticUpdateWaitMs);
  }
  if (source && outcome.kind === 'adopted' && !memberHome()) console.log('Next: myco setup');
}

// ---------------------------------------------------------------------------
// --check path
// ---------------------------------------------------------------------------

async function runCheck(channel: ReleaseChannel, deps: UpgradeDeps, target: string | null, aheadOfServer: boolean): Promise<void> {
  const currentVersion = deps.currentVersion ?? getPluginVersion();
  const home = deps.home ?? resolveMycoHome();
  const flags = `${channel === effectiveUpdateChannel(home) ? '' : ` --channel ${channel}`}${aheadOfServer ? ' --ahead-of-server' : ''}`;
  const bounds = updateBounds(home, aheadOfServer, (deps.now ?? Date.now)());
  console.log(`Checking for updates on the '${channel}' channel…`);

  if (target !== null) {
    const { refs, held } = await resolveUpdateRelease(target, channel, deps, bounds);
    if (held !== undefined) {
      console.log(`Myco: from ${currentVersion} to ${currentVersion} on channel ${channel} (check only).`);
      console.log(heldUpdateWords(home, held));
      console.log('Agents refreshed: no (check only).');
      return;
    }
    if (refs === null) throw new Error(`myco update --check: no release found for version ${target}`);
    const eligible = admitsUpdate(refs.targetVersion, currentVersion, channel, true);
    console.log(`Myco: from ${currentVersion} to ${eligible ? refs.targetVersion : currentVersion} on channel ${channel} (check only${eligible ? '' : `; ${explicitUpdateRefusal(refs.targetVersion, currentVersion, channel)}`}).`);
    console.log('Agents refreshed: no (check only).');
    if (eligible) console.log(`Run \`myco update --target-version ${target}${flags}\` to apply.`);
    return;
  }

  const checkFn = deps.checkFn ?? resolveMycoPackageCheck;
  let checkResult: Awaited<ReturnType<typeof resolveMycoPackageCheck>>;
  try {
    checkResult = await checkFn(
      currentVersion,
      channel,
      // The running binary supplies the installed version.
      currentVersion,
      updateBudget(deps).fetch,
      bounds,
    );
  } catch (err) {
    console.error(
      `myco update --check: failed to fetch releases — ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }

  // What is recorded is advised to everyone here as a plain `myco update`, which goes ahead of no server.
  if (!aheadOfServer) recordUpdateCheck(home, channel, currentVersion, checkResult.latest_version);
  console.log(`Myco: from ${currentVersion} to ${checkResult.latest_version ?? currentVersion} on channel ${channel} (check only).`);
  console.log('Agents refreshed: no (check only).');
  if (checkResult.held !== undefined) {
    console.log(heldUpdateWords(home, checkResult.held));
  } else if (checkResult.update_available) {
    console.log(`Update available: ${currentVersion} → ${checkResult.latest_version}`);
    console.log(`Run \`myco update${flags}\` to apply.`);
  } else if (checkResult.staying_put) {
    console.log(`The newest eligible '${channel}' release is older than installed ${currentVersion}; staying put.`);
  } else {
    console.log(`myco ${currentVersion} is up to date on the '${channel}' channel.`);
    if (checkResult.latest_version) {
      console.log(`  Latest: ${checkResult.latest_version}`);
    }
  }
}
