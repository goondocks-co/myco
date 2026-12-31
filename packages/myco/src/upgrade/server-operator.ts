import { createHash, randomUUID } from 'node:crypto';
import {
  SERVER_UPDATE_PROTOCOL, automaticRequestSql, bindOperatorSql, observeReleaseSql, personRequest, recordLookSql,
  refuseServerUpdateSql, SERVER_UPDATE_STEPS, serverChannel, updateEligibility, type UpdateReason,
} from '@goondocks/myco-shared/server-update';
import { binarySha256 } from '../install/place-binary.js';
import { readInstallMarker } from '../install/marker-reader.js';
import { isRunningExecutable } from '../runtime/binary-resolution.js';
import { getPluginVersion } from '../version.js';
import { afterRunnerUpdate, outsideRunnerUpdate, RUNNER_UPDATE_WAIT_MS } from '../runner/update.js';
import { systemRunner } from '../server/runner.js';
import { OperatorBusy } from '../runtime/operator-lock.js';
import { readDeploymentMembership } from '../member/registry.js';
import { confirm, type Ask } from '../setup/prompt.js';
import type { GitHubRelease } from './release-assets.js';
import { readServerReleases, resolve, stage } from './server-release.js';
import { discoveryDue, SERVER_PROGRAM_TIMEOUT_MS } from './operator-kick.js';
import { acceptedUpdate, matchesBinding, observation, operatorAction, preflight, settleAttempt } from './server-program.js';
import { operatorFor, stateFor, type Database, type Launch, type Operator, type OperatorOptions, type HostedOptions, type Opportunity } from './operator-target.js';
import { localProgram } from '../server/local-program.js';
import { ConfirmedServerChanged, localHandoff, requireTarget, sameBinding, sameTarget, type Binding, type OperatorTarget } from '../runtime/operator-state.js';
import { observedIdentity } from '../server/cloudflare-operator.js';

const consent = (ask: Ask) => confirm(ask, 'Should this machine keep the server up to date?', 'an interactive terminal');

export class ConsentRefused extends Error {}

async function bind(operator: Operator, db: Database, options: OperatorOptions, setup: boolean) {
  const home = options.mycoHome;
  const { bindingFile } = stateFor(options);
  const membership = readDeploymentMembership(db.target.origin, home);
  if (!membership?.memberId) throw new Error(`Sign in to this server with myco login ${db.target.origin} before binding its operator.`);
  const { machineId, memberId } = membership;
  let row = await db.read();
  if (row.state === 'accepted') throw acceptedUpdate(db, row);
  const pickup = setup || (options.ask && await consent(options.ask));
  if (!pickup && (row.fingerprint || (!options.ask && !operator.allowScript))) {
    throw new Error('Run myco server update on the bound machine or bind this machine at a terminal.');
  }
  const automatic = pickup && options.ask && await confirm(options.ask,
    'Update it automatically when a release comes out on its channel?', 'an interactive terminal');
  const proof = randomUUID();
  const revision = row.revision;
  const disable = !!pickup && automatic === false;
  const fingerprint = createHash('sha256').update(JSON.stringify(disable ? [proof, revision, false] : [proof, automatic ? revision : null])).digest('hex');
  const writeBinding = async () => {
    const live = await db.live();
    await db.confirm(live.servingRelease);
    return db.write(bindOperatorSql({ machineId, memberId, fingerprint, ...live }, Date.now(), observedIdentity(row)));
  };
  let receipt = await writeBinding();
  if (!receipt) {
    row = await db.read();
    if (row.state === 'accepted') throw acceptedUpdate(db, row);
    if (!pickup && row.fingerprint) throw new Error('Another machine holds this server.');
    receipt = await writeBinding();
  }
  if (!receipt) throw new Error('A server update is already active.');
  if (!receipt.generation) throw new Error('The server did not confirm the operator generation.');
  const binding = { ...db.target, machineId, memberId, fingerprint, generation: receipt.generation, automaticPickup: !!pickup };
  bindingFile.write(home, disable ? { ...binding, automaticPickup: false } : binding);
  if (automatic || disable) {
    try {
      if (!options.setAutomatic) throw new Error('This program cannot change the automatic update setting.');
      await options.setAutomatic(binding.origin, { proof, revision, ...(disable && { automatic: false as const }) });
      if (disable) bindingFile.write(home, binding);
    } catch (error) {
      const status = disable ? 'This machine is bound. Pickup is paused until you turn off automatic updates and bind again.' : 'This machine is bound and can pick up requests.';
      throw new ConsentRefused(`${status} Automatic server updates were not confirmed. ${error instanceof Error ? error.message : String(error)} Check the server update setting.`, { cause: error });
    }
  }
  return binding;
}

async function prepare(operator: Operator, db: Database, binding: Binding, options: OperatorOptions, mode: Opportunity, releases?: GitHubRelease[]) {
  const home = options.mycoHome;
  const { bindingFile, attemptFile } = stateFor(options);
  let row = await observation(db, binding);
  const live = { servingVersion: row.servingVersion, servingRelease: row.servingRelease };
  const channel = serverChannel(live.servingRelease, row.configuredChannel);
  const due = discoveryDue(binding);
  if (!row.id && (mode === 'manual' || (mode === 'daily' && due) || row.lookAskedAt !== null)) {
    releases ??= await readServerReleases(options, channel);
    const latest = resolve(releases, channel);
    await db.write(observeReleaseSql(row, latest?.targetVersion ?? null, Date.now()));
    await db.write(recordLookSql(row, latest?.targetVersion ?? null, Date.now(), binding.automaticPickup));
    if (!latest) {
      if (mode === 'manual') throw new Error('No published release for this platform and server channel.');
      bindingFile.write(home, { ...binding, checked: Date.now() });
      return null;
    }
    row = await observation(db, binding);
    if (row.servingVersion !== live.servingVersion || row.servingRelease !== live.servingRelease ||
        channel !== serverChannel(row.servingRelease, row.configuredChannel)) throw new Error('The server changed during discovery.');
    if (mode === 'manual') {
      const eligible = updateEligibility(latest.targetVersion, row.servingRelease, channel);
      if (eligible !== 'newer' && eligible !== 'equal') throw new Error('No eligible release. Check the server channel.');
      const target = { release: latest.targetVersion, channel };
      if (!await db.write(personRequest(row, target, randomUUID(), Date.now(), binding.memberId))) {
        throw new Error('Another server update is pending. Check the server page.');
      }
    } else {
      await db.write(automaticRequestSql(row, randomUUID(), Date.now()));
      bindingFile.write(home, { ...binding, checked: Date.now() });
    }
    row = await observation(db, binding);
  }
  if (!row.id || !row.release || !row.channel || row.state !== 'pending') return null;
  if (row.servingVersion !== live.servingVersion || row.servingRelease !== live.servingRelease) throw new Error('The server changed during discovery.');
  const held = { ...live, fingerprint: row.fingerprint, generation: row.generation, id: row.id, attempt: randomUUID() };
  const refuse = async (reason: UpdateReason): Promise<never> => {
    if (!await db.write(refuseServerUpdateSql(held, reason, Date.now()))) throw new Error('The pending update changed.');
    throw new Error(`Server update refused (${reason}). ${SERVER_UPDATE_STEPS[reason]}`);
  };
  if (row.protocol !== SERVER_UPDATE_PROTOCOL) return refuse('unsupported_protocol');
  if (row.channel !== channel) return refuse('wrong_channel');
  const eligibility = updateEligibility(row.release, live.servingRelease, channel);
  if (eligibility !== 'equal' && eligibility !== 'newer') return refuse(eligibility);
  const attempt = { v: 1 as const, ...binding, ...held, release: row.release, channel, protocol: row.protocol, cpuLimit: options.cpuLimit,
    byHand: mode === 'manual' };
  if (eligibility === 'equal' && !options.cpuLimit) {
    const job = { ...attempt, program: null, digest: null };
    attemptFile.write(home, job);
    await outsideRunnerUpdate(home, () => settleAttempt(operator, options, 'apply', db), options.runnerWait);
    return null;
  }
  return stage(options, attempt, releases, { refuse });
}

async function start(operator: Operator, options: OperatorOptions, mode: Opportunity) {
  const home = options.mycoHome;
  const settled = await settleAttempt(operator, options, mode);
  if (settled.stop) return settled.job;
  let { binding } = settled;
  if (mode === 'recover') return null;
  if (mode === 'setup' && (!options.ask || (!binding && !await consent(options.ask)))) return null;
  if (mode !== 'manual' && mode !== 'setup') {
    if (!binding?.automaticPickup) return null;
  }
  const db = settled.db ?? await preflight(operator, options);
  if (!options.local && options.ask && (mode === 'manual' || mode === 'setup')) stateFor(options).rememberPath(home);
  if (mode === 'manual' && !binding && db.bootstrap && await outsideRunnerUpdate(home, db.bootstrap, options.runnerWait)) {
    if (options.ask && await consent(options.ask)) {
      const current = operatorFor(options);
      await bind(current, await preflight(current, options), options, true);
    }
    return null;
  }
  if (binding && options.ask && (mode === 'setup' || mode === 'manual')) {
    const row = await db.read();
    const changed = operator.memberChanged?.(binding);
    if (!matchesBinding(row, binding) || !binding.automaticPickup || changed) {
      if (await consent(options.ask)) binding = await bind(operator, db, options, true);
      else if (mode === 'setup') return null;
      else if (!matchesBinding(row, binding) || changed) throw new Error('Another machine holds this server. Run myco server update at a terminal to bind this machine.');
    }
  }
  binding ??= await bind(operator, db, options, mode === 'setup');
  if (!binding || mode === 'setup') return null;
  return prepare(operator, db, binding, options, mode, settled.releases);
}

export async function operateServer(options: OperatorOptions, mode: Opportunity) {
  const job = await operatorAction(options, async operator => {
    if (options.confirmed && (!sameTarget(options.confirmed, operator.target) || !sameBinding(options.confirmed, stateFor(options).bindingFile.read(options.mycoHome)))) throw new ConfirmedServerChanged();
    const next = await start(operator, options, mode);
    if (!next) operator.prune();
    return next;
  }, mode === 'manual' || mode === 'setup');
  if (job) await launch(options, job);
}

/** The release the server this machine keeps up to date runs now. */
export const servingHere = (options: OperatorOptions) => operatorAction(options, async operator => {
  if (options.confirmed && !sameTarget(options.confirmed, operator.target)) throw new ConfirmedServerChanged('Which release it runs now was not recorded.');
  return (await (await operator.connect()).live()).servingRelease;
}, true);

async function bindReplacement(options: OperatorOptions, target: OperatorTarget) {
  const home = options.mycoHome;
  const later = `To bind later, run myco login ${target.origin} and myco server update --target local at a terminal.`;
  try {
    await operatorAction(options, async operator => {
      requireTarget(target, operator.target);
      if (!localProgram(home)) return;
      const db = await preflight(operator, options);
      const binding = stateFor(options).bindingFile.read(home);
      const row = await db.read();
      if (binding && matchesBinding(row, binding)) await observation(db, binding, row);
      else if (readDeploymentMembership(target.origin, home)?.memberId) {
        await options.settings(target.origin);
        await bind(operator, db, options, false);
      } else options.report?.(later);
    });
  } catch (error) {
    (options.report ?? console.warn)(`Server started. ${String(error)} ${later}`);
  }
}

async function launch(options: OperatorOptions, job: Launch) {
  const home = options.mycoHome;
  const { operatorHome, command } = stateFor(options);
  if (!job.program) throw new Error('Missing server update program.');
  const action = job.replacement ? 'replace' : 'apply';
  let result;
  try {
    // The program may first wait for another run on this machine that took the same update.
    result = await systemRunner().run(job.program, [...command, action, home, job.attempt],
      { output: options.terminal, cwd: operatorHome(home), timeoutMs: RUNNER_UPDATE_WAIT_MS + 2 * SERVER_PROGRAM_TIMEOUT_MS, env: { ...process.env, MYCO_HOME: home, CI: 'true' } });
  } finally {
    if (job.replacement) localHandoff(home, job.attempt).clear();
  }
  try { await operatorAction(options, async operator => operator.prune()); }
  // Whoever holds the lock cleans up at its own end.
  catch (error) { if (!(error instanceof OperatorBusy)) console.error('Could not clean up staged server programs:', String(error)); }
  if (result.stdout) options.report?.(result.stdout.trim());
  if (result.code !== 0) throw new Error(result.stderr.trim() || `Server update interrupted. Run myco server update --target ${stateFor(options).kind}.`);
  if (job.replacement) await bindReplacement(options, job.replacement);
}

/** Only the installed checkout that the owner verified may deploy its embedded Worker. */
export async function deploySource(options: HostedOptions, commit: string) {
  const home = options.mycoHome;
  const marker = readInstallMarker(home, true);
  if (process.env.CI || process.platform !== 'darwin' || marker?.source !== 'checkout' || marker.commit !== commit ||
      process.env.MYCO_SOURCE_DEPLOY_COMMIT?.toLowerCase() !== commit || marker.version !== getPluginVersion() ||
      !isRunningExecutable(marker.bin) || binarySha256(marker.bin) !== marker.binary_sha256.toLowerCase()) {
    throw new Error('Source deployment requires the verified installation from make source-deploy.');
  }
  await afterRunnerUpdate(home, options.runnerWait);
  const pending = await operatorAction(options, operator => outsideRunnerUpdate(home, async () => {
    const settled = await settleAttempt(operator, options, 'source');
    if (settled.stop) return settled;
    const db = settled.db ?? await preflight(operator, options);
    if (!db.source) throw new Error('Source deployment unavailable.');
    await db.source();
    if (settled.binding) await observation(db, settled.binding);
  }, options.runnerWait), true);
  if (pending) {
    if (pending.job) await launch(options, pending.job);
    throw new Error('A release update needed settlement. Run make source-deploy again to deploy the source build.');
  }
}
