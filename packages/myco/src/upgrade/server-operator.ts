import { createHash, randomUUID } from 'node:crypto';
import {
  SERVER_UPDATE_PROTOCOL, automaticRequestSql, bindOperatorSql, observeReleaseSql, personRequest,
  refuseServerUpdateSql, serverChannel, updateEligibility, type UpdateReason, type ServerChannel,
} from '@goondocks/myco-shared/server-update';
import { RELEASE_POLICY } from '../../scripts/release-policy.mjs';
import { readDeploymentRecord, type DeploymentRecord } from '../server/cloudflare.js';
import { withCloudflareOperation } from '../server/cloudflare-operation.js';
import { operatorTarget, unattendedRunner, type OperatorDatabase } from '../server/cloudflare-operator.js';
import { bootstrapCloudflareUpdates, cloudflareUpdateLines } from '../server/cloudflare-lifecycle.js';
import { openCloudflareUpdate } from '../server/cloudflare-update-receipt.js';
import { outsideRunnerUpdate } from '../runner/update.js';
import { systemRunner } from '../server/runner.js';
import { readDeploymentMembership } from '../member/registry.js';
import { AUTOMATIC_UPDATE_INTERVAL_MS } from '../member/automatic-update-state.js';
import { confirm, type Ask } from '../setup/prompt.js';
import { stageBinary, DEFAULT_BINARY_UPDATE_DEPS, type StageBinaryDeps } from './apply-binary.js';
import { fetchMycoReleases } from './release-resolver.js';
import { assetName, pickRelease, resolveAssetRefs, resolveTargetTriple, type GitHubRelease } from './release-assets.js';
import { observation, preflight, type OperatorOptions } from './server-program.js';
import { attemptFile, bindingFile, operatorHome, operatorProgram, requireTarget, type Journal, type Binding } from './operator-state.js';

const SERVER_PROGRAM_TIMEOUT_MS = 2 * 60 * 60_000;
type Opportunity = 'setup' | 'manual' | 'daily' | 'contact' | 'hint' | 'recover';
type Options = OperatorOptions & {
  ask?: Ask;
  releases?: () => Promise<GitHubRelease[]>;
  binary?: StageBinaryDeps;
};

const consent = (ask: Ask) => confirm(ask, 'Should this machine keep the server up to date?', 'an interactive terminal');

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
  const fingerprint = createHash('sha256').update(JSON.stringify([proof, automatic ? row.revision : null])).digest('hex');
  const receipt = await db.write(bindOperatorSql({ machineId, memberId, fingerprint, ...live }, Date.now()));
  if (!receipt) throw new Error('A server update is already active.');
  if (!receipt.generation) throw new Error('The server did not confirm the operator generation.');
  const binding = { ...db.target, machineId, memberId, fingerprint, generation: receipt.generation, automaticPickup: !!pickup };
  bindingFile.write(home, binding);
  if (automatic) {
    const result = await options.settings(binding.origin, { enableServerUpdates: proof, revision: row.revision });
    if (result.enabled !== true) throw new Error('Automatic updates were not confirmed. Check the server update setting.');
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
  if (row.state === 'accepted') throw new Error('Recovery needed on the machine with the accepted journal.');
  const live = await db.live();
  if (live.servingVersion !== row.servingVersion || live.servingRelease !== row.servingRelease) {
    throw new Error('The serving Worker no longer matches the operator record.');
  }
  const channel = serverChannel(live.servingRelease, row.configuredChannel);
  let releases: GitHubRelease[] | undefined;
  const due = !binding.checked || Date.now() - binding.checked >= AUTOMATIC_UPDATE_INTERVAL_MS;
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
  const refs = resolve(releases ?? await (options.releases ?? fetchMycoReleases)(), channel, row.release);
  if (!refs || refs.targetVersion !== row.release) return refuse('unavailable');
  const binary = options.binary ?? DEFAULT_BINARY_UPDATE_DEPS;
  const root = operatorHome(home);
  const staged = await stageBinary({ refs, platform: process.platform, home: root, localAppData: root,
    signal: AbortSignal.timeout(10 * 60_000) }, binary);
  if ('error' in staged) return refuse('verification_failed');
  const program = operatorProgram(home, row.release);
  const job: Journal = { ...binding, ...held, release: row.release, channel, protocol: row.protocol,
    program, digest: await binary.computeSha256(program), cpuLimit: options.cpuLimit };
  attemptFile.write(home, job);
  return job;
}

async function start(record: DeploymentRecord, options: Options, mode: Opportunity) {
  const home = options.mycoHome;
  const job = attemptFile.read(home);
  if (job) {
    requireTarget(job, operatorTarget(record));
    if (job.program !== operatorProgram(home, job.release) ||
        job.digest !== await (options.binary ?? DEFAULT_BINARY_UPDATE_DEPS).computeSha256(job.program)) {
      throw new Error('Recovery needs the original verified server update program on this machine.');
    }
    return job;
  }
  if (mode === 'recover') return null;
  let binding = bindingFile.read(home);
  if (binding) requireTarget(binding, operatorTarget(record));
  if (mode === 'setup' && (binding || !options.ask || !await consent(options.ask))) return null;
  if (mode !== 'manual' && mode !== 'setup') {
    if (!binding?.automaticPickup) return null;
    if (mode === 'contact' && (await options.settings(binding.origin)).serverUpdatePending !== true) return null;
  }
  if (mode === 'manual' && !binding) {
    const updated = await outsideRunnerUpdate(home, () => bootstrapCloudflareUpdates({
      ...options, runner: unattendedRunner(options.runner),
    }));
    if (updated) {
      for (const line of cloudflareUpdateLines(updated.summary)) options.report?.(line);
      options.report?.(`  Worker version applied: ${updated.versionId ?? 'unknown'}.`);
      if (options.ask && await consent(options.ask)) {
        const current = readDeploymentRecord(home);
        if (!current) throw new Error('Missing the updated deployment record.');
        await bind(await preflight(current, options), options, true);
      }
      return null;
    }
  }
  const db = await preflight(record, options);
  if (openCloudflareUpdate(record)) throw new Error('Recovery needed. Check myco server status for the retained receipt.');
  binding ??= await bind(db, options, mode === 'setup');
  if (!binding || mode === 'setup') return null;
  return prepare(db, binding, options, mode);
}

export async function operateServer(options: Options, mode: Opportunity) {
  const home = options.mycoHome;
  const job = await withCloudflareOperation(home, async () => {
    const record = readDeploymentRecord(home);
    if (!record || record.accountId !== options.accountId) throw new Error('Check the recorded Cloudflare account.');
    return start(record, options, mode);
  });
  if (!job) return;
  const result = await systemRunner().run(job.program, ['server', '__operator', 'apply', home, job.attempt],
    { cwd: operatorHome(home), timeoutMs: SERVER_PROGRAM_TIMEOUT_MS, env: { ...process.env, MYCO_HOME: home, CI: 'true' } });
  if (result.stdout) options.report?.(result.stdout.trim());
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'Server update interrupted. Check myco server status.');
}
