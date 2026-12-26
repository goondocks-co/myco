import { OWNER_UNCLAIMED, RUNNER_NEEDS_ADMIN, SIGN_IN_WAIT } from '@goondocks/myco-shared/setup-guidance';
import { hostname as osHostname, platform } from 'node:os';
import { deviceRefusal } from '@goondocks/myco-shared/member-protocol';
import { getMachineId } from '../machine-id.js';
import { getPluginVersion } from '../version.js';
import { deploymentUrl } from '../member/registry.js';
import {
  clearPending, isLiveRunner, newRunnerBearer, publishRunnerRecord, readRunnerRecord, RUNNER_RECORD_VERSION, stagePending, withRunnerLock,
  type PendingRegister, type RunnerLock, type RunnerRecord,
} from '../runner/runner-registry.js';
import { committedWith, RUNNER_POLL_PATH, type RunnerContact } from '../runner/runner-routes.js';
import { resolveMycoHome } from '../paths/home.js';
import { runDeviceFlow, type DeviceFlowSpec, type DeviceGrant } from './device-flow.js';
import { parseFlags } from './flags.js';
import { machineNameOf } from '../member/join-code.js';
import { defaultRunnerName, RUNNER_ADDRESS_RULE, runnerRemovalWords, RUNNER_NAME_PATTERN, RUNNER_NAME_RULE, runnerServerUrl, type RunnerCliDeps } from './runner-deps.js';

/** Poll errors after which the Deployment may nonetheless have committed the registration. */
const MAYBE_COMMITTED_CODES: readonly string[] = ['unreachable', 'unreadable', 'expired_token', 'invalid_grant'];
/** Failures that leave the registration open for a later run to settle. */
const TRANSIENT_CODES: readonly string[] = ['unreachable', 'unreadable'];

export interface RegisteredRunner {
  runnerId: string;
  name: string;
  deploymentId: string;
}

const runnerRegistration = (serverUrl: string, name: string, replace: boolean): DeviceFlowSpec<RegisteredRunner> => ({
  noun: 'registration',
  secret: 'registration',
  startPath: '/auth/runner/start',
  pollPath: RUNNER_POLL_PATH,
  announce: (userCode) => [
    `Open ${serverUrl}/device?code=${encodeURIComponent(userCode)} on a machine signed in to the dashboard.`,
    `Code: ${userCode}`,
    SIGN_IN_WAIT,
    replace ? `Review the request to replace registration for ${name}. Approval keeps the same machine and history, and ends its previous access. Waiting for approval…` : `The approver is asked to "Register a runner named ${name}". Check the details and approve it there. Waiting for approval…`,
  ],
  accept: (response, answer) => response.ok && answer.registered === true && typeof answer.runnerId === 'string'
    && typeof answer.name === 'string' && typeof answer.deploymentId === 'string'
    ? { runnerId: answer.runnerId, name: answer.name, deploymentId: answer.deploymentId } : null,
  startRefusals: { no_owner: OWNER_UNCLAIMED + ' Then run myco runner register again.', not_admin: RUNNER_NEEDS_ADMIN,
    runner_not_found: `no runner to replace is named ${name}; name the one this machine was with --name <name>, or leave out --replace to register a new one`,
    runner_name_ambiguous: `more than one runner is named ${name}; rename one of them on its machine's page in the dashboard, then try again`,
  },
  refusals: {
    runner_name_taken: `another runner is named ${name}: if it is this same machine registering again, run \`myco runner register ${serverUrl} --name ${name} --replace\`, otherwise choose another name with \`myco runner register ${serverUrl} --name <another>\``,
    access_denied: 'registration was denied in the dashboard; ask the owner or an admin to approve your code, then run myco runner register again',
    expired_token: `registration expired; run myco runner register ${serverUrl} --name ${name}${replace ? ' --replace' : ''} again`,
    invalid_grant: `registration has expired or was already used; run myco runner register ${serverUrl} --name ${name}${replace ? ' --replace' : ''} again`,
  },
  otherRefusal: 'the Deployment refused this registration; run myco runner register again',
});

/** Whether a registration's device grant can still be polled. */
function resumableGrant(pending: PendingRegister, now: number): DeviceGrant | null {
  if (pending.deviceCode === undefined || pending.userCode === undefined || pending.deviceExpiresAt === undefined || pending.pollIntervalSeconds === undefined) return null;
  if (now >= pending.deviceExpiresAt) return null;
  return { deviceCode: pending.deviceCode, userCode: pending.userCode, expiresAt: pending.deviceExpiresAt, intervalSeconds: pending.pollIntervalSeconds };
}

export const REGISTER_USAGE = 'usage: myco runner register <host> [--name <name>] [--replace]';

/** Register this machine as a runner of the Deployment at `<host>`, and report whether it is registered. */
export async function registerRunner(args: readonly string[], deps: RunnerCliDeps = {}): Promise<boolean> {
  const out = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const err = deps.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  const now = deps.now ?? Date.now;
  const fail = (line: string): boolean => { err(`myco runner register: ${line}`); return false; };

  const { positionals, flags } = parseFlags([...args]);
  if (positionals.length !== 1) return fail(REGISTER_USAGE);
  const serverUrl = runnerServerUrl(positionals[0]!);
  if (serverUrl === null) return fail(RUNNER_ADDRESS_RULE);
  const named = flags.get('name');
  if (named === 'true') return fail('--name needs a value');
  let name = named ?? defaultRunnerName((deps.hostname ?? osHostname)());
  if (!RUNNER_NAME_PATTERN.test(name)) return fail(RUNNER_NAME_RULE);

  const mycoHome = deps.mycoHome ?? resolveMycoHome();
  const replace = flags.get('replace') === 'true';
  const existing = readRunnerRecord(serverUrl, mycoHome);
  if (existing?.removed === true) return fail(runnerRemovalWords(serverUrl));
  if (replace && isLiveRunner(existing)) {
    name = named ?? existing.name;
  }
  if (isLiveRunner(existing) && !replace) return fail(`this machine is already registered with ${serverUrl} as ${existing.name}; start it with \`myco runner run --server ${serverUrl}\`, or register it afresh with --replace`);

  const machine = { machineId: deps.machineId ?? getMachineId(), machineName: machineNameOf((deps.hostname ?? osHostname)()), os: (deps.os ?? platform)() };
  const metadata = { machineId: machine.machineId, os: machine.os, version: getPluginVersion() };

  const commit = (lock: RunnerLock, candidate: string, registered: RegisteredRunner, contact?: RunnerContact): boolean => {
    const record: RunnerRecord = {
      version: RUNNER_RECORD_VERSION, serverUrl: deploymentUrl(serverUrl), deploymentId: registered.deploymentId, runnerId: registered.runnerId, name: registered.name, token: candidate,
      ...(contact === undefined ? {} : { tokenId: contact.credential.id, tokenExpiresAt: contact.credential.expiresAt, refreshAfter: contact.credential.refreshAfter }),
    };
    publishRunnerRecord(lock, record);
    out(`Registered runner ${registered.name} (${registered.runnerId}) with ${serverUrl}.`);
    out(`Start it with: myco runner run --server ${serverUrl}`);
    return true;
  };
  const commitContact = (lock: RunnerLock, candidate: string, contact: RunnerContact): boolean =>
    commit(lock, candidate, { runnerId: contact.runner.id, name: contact.runner.name, deploymentId: contact.runner.deploymentId }, contact);

  let taken: string | undefined;
  const locked = await withRunnerLock(serverUrl, async (lock): Promise<boolean> => {
    const held = readRunnerRecord(serverUrl, mycoHome);
    if (held?.removed === true) return fail(runnerRemovalWords(serverUrl));
    // A replacement is staged beside the acknowledged credential, which stays usable until the new one commits.
    if (isLiveRunner(held) && !replace) return fail(`this machine is already registered with ${serverUrl} as ${held.name}`);
    let pending: PendingRegister | null = held?.pending?.kind === 'register' ? held.pending : null;
    let grant: DeviceGrant | null = null;
    let displayName = name;
    if (pending !== null) {
      displayName = pending.name ?? held!.name;
      const settled = await committedWith(serverUrl, pending.candidate, metadata, deps.fetch, mycoHome);
      if (settled.kind === 'committed') return commitContact(lock, pending.candidate, settled.contact);
      if (settled.kind === 'unknown') return fail(`could not tell whether the earlier registration completed (${settled.detail}); run myco runner register ${serverUrl} --name ${named ?? displayName}${replace ? ' --replace' : ''} again to settle it`);
      grant = (replace && pending.replace !== true) || (named !== undefined && named !== displayName) ? null : resumableGrant(pending, now());
      if (grant === null) {
        clearPending(lock);
        pending = null;
        displayName = name;
      }
    }
    if (pending === null) {
      pending = { kind: 'register', candidate: newRunnerBearer(), name: displayName, ...(replace ? { replace: true } : {}), startedAt: now() };
      stagePending(lock, pending, displayName);
    }
    const candidate = pending.candidate;
    const registration = pending;

    const retry = `myco runner register ${serverUrl} --name ${displayName}${replace ? ' --replace' : ''}`;
    const flow = await runDeviceFlow(serverUrl, runnerRegistration(serverUrl, displayName, replace), { name: displayName, ...machine, candidate,
      ...(replace ? { replace: true, ...(isLiveRunner(held) ? { runnerId: held.runnerId } : {}) } : {}) },
      { fetch: deps.fetch, stdout: out, sleep: deps.sleep, clock: now },
      {
        onStarted: (started) => {
          stagePending(lock, {
            ...registration, deviceCode: started.deviceCode, userCode: started.userCode, deviceExpiresAt: started.expiresAt, pollIntervalSeconds: started.intervalSeconds,
          }, displayName);
        },
        ...(grant === null ? {} : { resume: grant }),
      });
    if (flow.ok) return commit(lock, candidate, flow.answer);

    if (MAYBE_COMMITTED_CODES.includes(flow.code)) {
      const settled = await committedWith(serverUrl, candidate, metadata, deps.fetch, mycoHome);
      if (settled.kind === 'committed') return commitContact(lock, candidate, settled.contact);
      if (settled.kind === 'unknown') return fail(`${flow.reason} (${flow.code}); the registration may still have completed — run \`${retry}\` again to settle it`);
    }
    if (TRANSIENT_CODES.includes(flow.code)) return fail(`${flow.reason} (${flow.code}); run \`${retry}\` again to pick it up`);
    clearPending(lock);
    if (flow.code === deviceRefusal.key.runner_name_taken) { taken = displayName; return fail(flow.reason); }
    return fail(`${flow.reason} (${flow.code})`);
  }, mycoHome);
  if (!locked.held) return fail(`another myco runner process is working on ${serverUrl}${locked.holder === null ? '' : ` (process ${locked.holder.pid})`}`);
  const another = taken === undefined ? null : await deps.anotherName?.(taken) ?? null;
  return another === null ? locked.value : registerRunner([positionals[0]!, '--name', another], deps);
}
