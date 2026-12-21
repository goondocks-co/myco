import { createHash, randomUUID } from 'node:crypto';
import {
  SERVER_UPDATE_PROTOCOL, automaticRequestSql, bindOperatorSql, observeReleaseSql, personRequest,
  refuseServerUpdateSql, serverChannel, updateEligibility, type UpdateReason, type ServerChannel,
} from '@goondocks/myco-shared/server-update';
import { RELEASE_POLICY } from '../../scripts/release-policy.mjs';
import { cloudflareSchemaVersion, D1_STATEMENT_TIMEOUT_MS, VECTOR_FILTER_WAIT_MS, OPERATOR_NETWORK_RETRY_BUDGET_MS, readDeploymentRecord, type DeploymentRecord } from '../server/cloudflare.js';
import { withCloudflareOperation } from '../server/cloudflare-operation.js';
import { binarySha256 } from '../install/adoption.js';
import { readInstallMarker } from '../install/marker-reader.js';
import { isRunningExecutable } from '../runtime/binary-resolution.js';
import { getPluginVersion } from '../version.js';
import { abandonAttempt, reconcileServing, operatorTarget, type OperatorDatabase } from '../server/cloudflare-operator.js';
import { CLAIM_WAIT_MS } from '../server/cloudflare-maintenance.js';
import { WORKER_UPDATE_RETRY_MS } from '../server/cloudflare-worker-update.js';
import { D1_UPDATE_CEILING_MS } from '../server/cloudflare-migration-pacing.js';
import { REQUEST_SCHEMA, bootstrapCloudflareUpdates, cloudflareUpdateLines, updateCloudflareDeployment } from '../server/cloudflare-lifecycle.js';
import { openCloudflareUpdate } from '../server/cloudflare-update-receipt.js';
import { outsideRunnerUpdate } from '../runner/update.js';
import { systemRunner } from '../server/runner.js';
import { readDeploymentMembership } from '../member/registry.js';
import { AUTOMATIC_UPDATE_INTERVAL_MS } from '../member/automatic-update-state.js';
import { confirm, type Ask } from '../setup/prompt.js';
import { stageBinary, DEFAULT_BINARY_UPDATE_DEPS, type StageBinaryDeps } from './apply-binary.js';
import { fetchMycoReleases } from './release-resolver.js';
import { assetName, pickRelease, resolveAssetRefs, resolveTargetTriple, type GitHubRelease } from './release-assets.js';
import { matchesBinding, observation, preflight, settleEqual, type OperatorOptions } from './server-program.js';
import { attemptFile, bindingFile, operatorHome, operatorProgram, pruneOperatorPrograms, readAttempt, requireTarget, sameTarget, type Journal, type Binding } from '../runtime/operator-state.js';

const SETTLEMENT_MS = 10 * D1_STATEMENT_TIMEOUT_MS;
const PREFLIGHT_AND_ACTIVATION_MS = 2 * OPERATOR_NETWORK_RETRY_BUDGET_MS;
export const SERVER_PROGRAM_TIMEOUT_MS = PREFLIGHT_AND_ACTIVATION_MS + VECTOR_FILTER_WAIT_MS + CLAIM_WAIT_MS
  + D1_UPDATE_CEILING_MS + WORKER_UPDATE_RETRY_MS + SETTLEMENT_MS;

export function discoveryDue(binding: Binding, now = Date.now()) {
  return !binding.checked || now < binding.checked || now - binding.checked >= AUTOMATIC_UPDATE_INTERVAL_MS;
}
type Opportunity = 'setup' | 'manual' | 'daily' | 'contact' | 'hint' | 'recover';
type Options = OperatorOptions & {
  ask?: Ask;
  releases?: () => Promise<GitHubRelease[]>;
  binary?: StageBinaryDeps;
};

const consent = (ask: Ask) => confirm(ask, 'Should this machine keep the server up to date?', 'an interactive terminal');

export class ConsentRefused extends Error {}

async function bind(db: OperatorDatabase, options: Options, setup: boolean) {
  const home = options.mycoHome;
  const membership = readDeploymentMembership(db.target.origin, home);
  if (!membership?.memberId) throw new Error('Sign in to this server with myco login before binding its operator.');
  const { machineId, memberId } = membership;
  const row = await db.read();
  if (row.state === 'accepted') throw new Error('An accepted update needs recovery on its operator machine.');
  const pickup = setup || (options.ask && await consent(options.ask));
  if (!pickup && (row.fingerprint || !options.ask)) {
    throw new Error('Run myco server update on the bound machine or bind this machine at a terminal.');
  }
  const automatic = pickup && options.ask && await confirm(options.ask,
    'Update it automatically when a release comes out on its channel?', 'an interactive terminal');
  const live = await db.live();
  await db.confirm(live.servingRelease);
  const proof = randomUUID();
  const disable = !!pickup && !automatic && !!row.automatic;
  const fingerprint = createHash('sha256').update(JSON.stringify(disable ? [proof, row.revision, false] : [proof, automatic ? row.revision : null])).digest('hex');
  const receipt = await db.write(bindOperatorSql({ machineId, memberId, fingerprint, ...live }, Date.now()));
  if (!receipt) throw new Error('A server update is already active.');
  if (!receipt.generation) throw new Error('The server did not confirm the operator generation.');
  const binding = { ...db.target, machineId, memberId, fingerprint, generation: receipt.generation, automaticPickup: !!pickup };
  bindingFile.write(home, disable ? { ...binding, automaticPickup: false } : binding);
  if (automatic || disable) {
    try {
      if (!options.setAutomatic) throw new Error('This program cannot change the automatic update setting.');
      await options.setAutomatic(binding.origin, { proof, revision: row.revision, ...(disable && { automatic: false as const }) });
      if (disable) bindingFile.write(home, binding);
    } catch (error) {
      const status = disable ? 'This machine is bound. Pickup is paused until you turn off automatic updates and bind again.' : 'This machine is bound and can pick up requests.';
      throw new ConsentRefused(`${status} Automatic server updates were not confirmed. ${error instanceof Error ? error.message : String(error)} Check the server update setting.`, { cause: error });
    }
  }
  return binding;
}

function resolve(releases: GitHubRelease[], channel: ServerChannel, exact?: string) {
  const triple = resolveTargetTriple();
  const release = pickRelease(exact ? releases.filter(r => r.tag_name === 'myco/v' + exact) : releases,
    channel, { asset: assetName(triple), minimumMajor: RELEASE_POLICY.minimumMajor });
  return release && resolveAssetRefs(release, triple);
}

async function prepare(db: OperatorDatabase, binding: Binding, options: Options, mode: Opportunity) {
  const home = options.mycoHome;
  let row = await observation(db, binding);
  if (row.state === 'accepted') {
    const receipt = readDeploymentRecord(home)?.updateReceipts?.find(entry => entry.owner === row.attempt);
    if (!receipt || (receipt.requestId && receipt.requestId !== row.id) || receipt.databaseId !== binding.database || !row.attempt || !row.id || !row.release || !row.channel ||
        receipt.release !== row.release || receipt.predecessor !== row.predecessor || row.predecessor !== row.servingVersion ||
        row.protocol !== SERVER_UPDATE_PROTOCOL) throw new Error('Recovery needs the matching accepted receipt on the operator machine.');
    const held = { ...binding, id: row.id, attempt: row.attempt, release: row.release, protocol: row.protocol, channel: row.channel,
      servingRelease: row.servingRelease, servingVersion: row.servingVersion };
    if (receipt.stage === 'abandoned') {
      await abandonAttempt(db, held);
      return null;
    }
    if (receipt.stage === 'rollback-serving') throw new Error('Finish rollback with myco server rollback --target cloudflare.');
    return stage(options, { ...held, cpuLimit: receipt.cpuLimit });
  }
  const live = await db.live();
  if (live.servingVersion !== row.servingVersion || live.servingRelease !== row.servingRelease) {
    throw new Error('The serving Worker no longer matches the operator record.');
  }
  const channel = serverChannel(live.servingRelease, row.configuredChannel);
  let releases: GitHubRelease[] | undefined;
  const due = discoveryDue(binding);
  if (!row.id && (mode === 'manual' || (mode === 'daily' && due))) {
    releases = await (options.releases ?? fetchMycoReleases)();
    const latest = resolve(releases, channel);
    if (!latest) throw new Error('No published release for this platform and server channel.');
    await db.write(observeReleaseSql(row, latest.targetVersion, Date.now()));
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
    throw new Error('Server update refused: ' + reason);
  };
  if (row.protocol !== SERVER_UPDATE_PROTOCOL) return refuse('unsupported_protocol');
  if (row.channel !== channel) return refuse('wrong_channel');
  const eligibility = updateEligibility(row.release, live.servingRelease, channel);
  if (eligibility !== 'equal' && eligibility !== 'newer') return refuse(eligibility);
  const attempt = { v: 1 as const, ...binding, ...held, release: row.release, channel, protocol: row.protocol, cpuLimit: options.cpuLimit };
  if (eligibility === 'equal' && !options.cpuLimit) {
    const job = { ...attempt, program: null, digest: null };
    attemptFile.write(home, job);
    await settleEqual(options, job, db);
    return null;
  }
  return stage(options, attempt, releases, refuse);
}

async function stage(options: Options, attempt: Omit<Journal, 'program' | 'digest' | 'v'>,
  releases?: GitHubRelease[], refuse?: (reason: UpdateReason) => Promise<never>) {
  const home = options.mycoHome;
  const refs = resolve(releases ?? await (options.releases ?? fetchMycoReleases)(), attempt.channel, attempt.release);
  if (!refs || refs.targetVersion !== attempt.release) {
    if (refuse) return refuse('unavailable');
    throw new Error('Recovery needs the requested release on this machine.');
  }
  const binary = options.binary ?? DEFAULT_BINARY_UPDATE_DEPS;
  const root = operatorHome(home);
  const staged = await stageBinary({ refs, platform: process.platform, home: root, localAppData: root,
    signal: AbortSignal.timeout(10 * 60_000) }, binary);
  if ('error' in staged) {
    if (refuse && staged.verificationFailed) return refuse('verification_failed');
    throw new Error(staged.error);
  }
  const program = operatorProgram(home, attempt.release);
  const job: Journal = { ...attempt, v: 1, program, digest: await binary.computeSha256(program) };
  attemptFile.write(home, job);
  return job;
}

async function start(record: DeploymentRecord, options: Options, mode: Opportunity) {
  const home = options.mycoHome;
  const job = readAttempt(home);
  if (job) {
    requireTarget(job, operatorTarget(record));
    const receipt = record.updateReceipts?.find(entry => entry.owner === job.attempt);
    if (receipt?.stage === 'abandoned') {
      const db = await preflight(record, options);
      const row = await observation(db, job);
      if (row.attempt === job.attempt) {
        if (row.id !== job.id || row.predecessor !== receipt.predecessor || row.release !== receipt.release) {
          throw new Error('The abandoned receipt does not match the accepted update.');
        }
        await abandonAttempt(db, job);
      }
      attemptFile.clear(home);
      return null;
    }
    if (job.program === null) {
      await settleEqual(options, job, await preflight(record, options));
      return null;
    }
    if (job.program !== operatorProgram(home, job.release) ||
        job.digest !== await (options.binary ?? DEFAULT_BINARY_UPDATE_DEPS).computeSha256(job.program)) {
      throw new Error('Recovery needs the original verified server update program on this machine.');
    }
    return job;
  }
  const receipt = openCloudflareUpdate(record);
  let binding = bindingFile.read(home);
  if (binding && !sameTarget(binding, operatorTarget(record))) {
    if (receipt || !options.ask || (mode !== 'manual' && mode !== 'setup')) requireTarget(binding, operatorTarget(record));
    binding = null;
  }
  if (mode === 'recover' && !receipt) return null;
  if (mode === 'setup' && (!options.ask || (!binding && !await consent(options.ask)))) return null;
  if (!receipt && mode !== 'manual' && mode !== 'setup') {
    if (!binding?.automaticPickup) return null;
    if (mode === 'contact' && (await options.settings(binding.origin)).serverUpdatePending !== true) return null;
  }
  const db = await preflight(record, options);
  if (receipt && (receipt.requestId || receipt.start >= REQUEST_SCHEMA)) {
    const row = await db.read();
    if (row.state === 'accepted') {
      if (!binding) throw new Error('Recovery needs the original operator binding.');
      return prepare(db, binding, options, mode);
    }
    if (receipt.requestId) throw new Error('The update receipt has no matching accepted request. Check myco server status.');
  }
  const resume = mode === 'manual' && receipt !== undefined;
  if (resume) binding = null;
  if (mode === 'manual' && !binding) {
    const updated = await outsideRunnerUpdate(home, () => receipt
      ? updateCloudflareDeployment(db.database) : bootstrapCloudflareUpdates(db.database));
    if (updated) {
      for (const line of cloudflareUpdateLines(updated.summary)) options.report?.(line);
      options.report?.(`  Worker version applied: ${updated.versionId ?? 'unknown'}.`);
      if (!resume && options.ask && await consent(options.ask)) {
        const current = readDeploymentRecord(home);
        if (!current) throw new Error('Missing the updated deployment record.');
        await bind(await preflight(current, options), options, true);
      }
      return null;
    }
  }
  if (receipt) throw new Error('Recovery needed. Run myco server update --target cloudflare to resume.');
  if (binding && options.ask && (mode === 'setup' || mode === 'manual')) {
    const row = await db.read();
    if (row.state !== 'accepted' && (!matchesBinding(row, binding) || !binding.automaticPickup)) {
      if (await consent(options.ask)) binding = await bind(db, options, true);
      else if (mode === 'setup') return null;
      else if (!matchesBinding(row, binding)) throw new Error('Another machine holds this server.');
    }
  }
  binding ??= await bind(db, options, mode === 'setup');
  if (!binding || mode === 'setup') return null;
  return prepare(db, binding, options, mode);
}

export async function operateServer(options: Options, mode: Opportunity) {
  const home = options.mycoHome;
  const job = await withCloudflareOperation(home, async () => {
    const record = readDeploymentRecord(home);
    if (!record) throw new Error('Missing Cloudflare deployment record.');
    const next = await start(record, options, mode);
    if (!next) pruneOperatorPrograms(home);
    return next;
  });
  if (!job?.program) return;
  const result = await systemRunner().run(job.program, ['server', '__operator', 'apply', home, job.attempt],
    { cwd: operatorHome(home), timeoutMs: SERVER_PROGRAM_TIMEOUT_MS, env: { ...process.env, MYCO_HOME: home, CI: 'true' } });
  try { withCloudflareOperation(home, () => pruneOperatorPrograms(home)); }
  catch (error) { console.error('Could not clean up staged server programs:', error); }
  if (result.stdout) options.report?.(result.stdout.trim());
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'Server update interrupted. Check myco server status.');
}

/** Only the installed checkout that the owner verified may deploy its embedded Worker. */
export async function deploySource(options: OperatorOptions, commit: string) {
  const home = options.mycoHome;
  const marker = readInstallMarker(home, true);
  if (process.env.CI || process.platform !== 'darwin' || marker?.source !== 'checkout' || marker.commit !== commit ||
      process.env.MYCO_SOURCE_DEPLOY_COMMIT?.toLowerCase() !== commit || marker.version !== getPluginVersion() ||
      !isRunningExecutable(marker.bin) || binarySha256(marker.bin) !== marker.binary_sha256.toLowerCase()) {
    throw new Error('Source deployment requires the verified installation from make source-deploy.');
  }
  await withCloudflareOperation(home, () => outsideRunnerUpdate(home, async () => {
    const record = readDeploymentRecord(home);
    if (!record || readAttempt(home)) throw new Error('Source deployment requires a deployment record with no pending operator attempt.');
    const binding = bindingFile.read(home);
    if (binding) requireTarget(binding, operatorTarget(record));
    const db = await preflight(record, options);
    if (!binding && await cloudflareSchemaVersion(db.database) >= REQUEST_SCHEMA && (await db.read()).fingerprint) {
      throw new Error('Use the bound operator machine to deploy this source build.');
    }
    const row = binding && await observation(db, binding);
    if (row?.state) throw new Error('Settle the server update request before deploying a source build.');
    const result = await updateCloudflareDeployment(db.database);
    for (const line of cloudflareUpdateLines(result.summary)) options.report?.(line);
    if (!result.versionId) throw new Error('Missing source deployment version.');
    if (row) await reconcileServing(db, row, result.versionId);
  }));
}
