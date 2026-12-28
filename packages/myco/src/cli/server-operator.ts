import fs from 'node:fs';
import { z } from 'zod';
import { withoutServerTelemetry } from './operator-telemetry.js';
import { withOperatorLock } from '../runtime/operator-lock.js';
import { finishKick, kickTarget } from '../upgrade/operator-kick.js';
import path from 'node:path';
import { openDeploymentRequests, type MemberVerbDeps } from './deployment-reader.js';
import { fetchMycoReleases, type ReadReleases } from '../upgrade/release-resolver.js';
import { CLOUDFLARE_ROLLBACK_COMMAND, CLOUDFLARE_UPDATE_COMMAND, openCloudflareUpdate, unsettledRequest } from '../server/cloudflare-update-receipt.js';
import { peekDeploymentRecord } from '../server/cloudflare.js';
import type { RunOptions } from '../server/runner.js';
import { outsideRunnerUpdate, type RunnerWait } from '../runner/update.js';
import { createCloudflareDeployment, type LifecycleOptions } from '../server/cloudflare-lifecycle.js';
import { operateServer, deploySource, servingHere } from '../upgrade/server-operator.js';
import { OperatorMaintenance, OperatorSignedOut, rollbackServer, runServerProgram } from '../upgrade/server-program.js';
import { carriedNative } from '../server/local-run.js';
import type { LocalPrepareDeps } from '../server/local-lifecycle.js';
import type { NativeOptions } from '../upgrade/operator-target.js';
import { operatorState, type Binding, type Target, UnreadableJournal } from '../runtime/operator-state.js';
import type { SetupDeps } from '../setup/steps.js';
import { askOnTerminal, type Ask } from '../setup/prompt.js';
import { SERVER_UPDATE_CONSENT_PATH } from '@goondocks/myco-shared/member-protocol';
import { SETTINGS_READ_PATH } from './member-config.js';
import { resolveMycoHome } from '../paths/home.js';
import { loginEnded } from '../member/refresh.js';
import { readDeploymentMembership } from '../member/registry.js';

export { ConsentRefused } from '../upgrade/server-operator.js';


export function loginRecovery(home: string, origin: string) {
  const record = peekDeploymentRecord(home);
  if (!record?.url || new URL(record.url).origin !== origin) return;
  const receipt = openCloudflareUpdate(record);
  if (!receipt) return;
  if (receipt.stage === 'rollback-serving') return `Finish rollback with ${CLOUDFLARE_ROLLBACK_COMMAND}.`;
  if (receipt.source) return 'Resume the source deployment with make source-deploy COMMIT=<40-hex-commit>.';
  return kickTarget(home, 'cloudflare', 'recover') ? 'A server update is recovering. Try again when it finishes.'
    : `Finish the server update with ${CLOUDFLARE_UPDATE_COMMAND}.`;
}

function optionsFor<T extends Partial<LifecycleOptions> & { local?: LocalPrepareDeps }>(home: string, options: T, fetchImpl?: MemberVerbDeps['fetch']) {
  const terminal: RunOptions['output'] = process.stdout.isTTY ? (stream, chunk) => { process[stream].write(chunk); } : undefined;
  return { ...options, mycoHome: home, terminal, async settings(origin: string, body = {}) {
    const client = await openDeploymentRequests('registry', { mycoHome: home, fetch: fetchImpl ?? options.fetchImpl }, origin);
    if (!client.ok) throw new OperatorSignedOut(client.error.message);
    const result = await client.value.post(SETTINGS_READ_PATH, body);
    if (!result.ok && result.error.code === 'unavailable') throw new OperatorMaintenance(result.error.message, result.error.hold);
    if (!result.ok) {
      const held = result.error.code === 'unauthorized' ? readDeploymentMembership(origin, home) : null;
      throw new (held && loginEnded(held) ? OperatorSignedOut : Error)(`${result.error.message} (${result.error.code})`);
    }
    if (result.value.persisted !== true) throw new Error('The server did not confirm the authenticated settings request.');
    return result.value;
  }, async setAutomatic(origin: string, body: { proof: string; revision: number; automatic?: false }) {
    const client = await openDeploymentRequests('registry', { mycoHome: home, fetch: fetchImpl ?? options.fetchImpl }, origin);
    if (!client.ok) throw new Error(client.error.message);
    const result = await client.value.post(SERVER_UPDATE_CONSENT_PATH, body);
    if (!result.ok) {
      const refusal = z.object({ leaf: z.string(), actual: z.number(), expected: z.number(), next: z.string() }).safeParse(result.error.result).data;
      const detail = refusal ? ` ${refusal.leaf} is at revision ${refusal.actual}, expected ${refusal.expected}. ${refusal.next}` : '';
      throw new Error(`${result.error.message} (${result.error.code})${detail}`);
    }
    if (result.value.enabled !== (body.automatic ?? true)) throw new Error('The server did not confirm automatic updates.');
  } };
}

export function createHostedServer(options: Parameters<typeof createCloudflareDeployment>[0], runnerWait?: RunnerWait) {
  return outsideRunnerUpdate(options.mycoHome ?? resolveMycoHome(), () => createCloudflareDeployment(options), runnerWait);
}

export function manualRollback(options: LifecycleOptions & { versionId?: string; message?: string }) {
  return rollbackServer(optionsFor(resolveMycoHome(), options));
}

export function manualUpdate(options: LifecycleOptions | { local: LocalPrepareDeps; report: (line: string) => void }, sourceCommit?: string) {
  if (sourceCommit !== undefined && !('local' in options)) return deploySource(optionsFor(resolveMycoHome(), options), sourceCommit);
  return operateServer({ ...optionsFor(resolveMycoHome(), options), ask: process.stdin.isTTY ? askOnTerminal : undefined }, 'manual');
}

/** Where a self-hosted server's releases, program files, service and answers come from; the real ones by default. */
type OwnServerDeps = Partial<Pick<NativeOptions, 'local' | 'releases' | 'binary'>> & Pick<LifecycleOptions, 'fetchImpl'>;

/** What a server command needs on the machine that holds the server's binding, whichever kind of server it is. */
function ownOptions(home: string, kind: Target, deps: OwnServerDeps = {}) {
  if (kind === 'local') return optionsFor(home, { local: { native: carriedNative(), log: console.log }, report: console.log, ...deps });
  const record = peekDeploymentRecord(home);
  if (!record) throw new Error('Missing Cloudflare deployment record.');
  return optionsFor(home, { accountId: record.accountId, report: console.log });
}

/** The update a person agreed to from `myco update` for the server `confirmed` names, and the release that server runs after it. */
export function updateServerHere(home: string, confirmed: Binding, deps: OwnServerDeps = {}): Promise<string> {
  return withoutServerTelemetry(async () => {
    const options = { ...ownOptions(home, confirmed.target, deps), ask: askOnTerminal, confirmed };
    await operateServer(options, 'manual');
    return servingHere(options);
  });
}

export async function setupOperator(home: string, ask: Ask | undefined, deps: SetupDeps, kind: Target) {
  if (kind === 'local') {
    const local = { ...deps.local, native: deps.local?.native ?? carriedNative(), fetchImpl: (deps.fetch as typeof fetch | undefined) ?? deps.local?.fetchImpl };
    const releases: ReadReleases = enough => fetchMycoReleases(deps.github?.fetchImpl, enough);
    return operateServer({ ...optionsFor(home, { local, report: deps.stdout ?? console.log }, deps.fetch), ask, releases }, 'setup');
  }
  const record = peekDeploymentRecord(home);
  if (!ask && !fs.existsSync(operatorState('cloudflare').attemptFile.file(home)) && !record?.updateReceipts?.some(unsettledRequest)) return;
  if (!record) throw new Error('Cloudflare setup needs the deployment record.');
  const options = optionsFor(home, { ...deps.cloudflare, accountId: record.accountId, fetchImpl: deps.fetch as typeof fetch }, deps.fetch);
  if (!ask) return operateServer(options, 'recover');
  await operateServer({ ...options, ask: async question => await ask(question) ?? 'no' }, 'setup');
}

export async function operatorCommand(args: string[]) {
  const kind = args[0] === 'local' ? 'local' : 'cloudflare';
  const [action, home, attempt] = kind === 'local' ? args.slice(1) : args;
  if (!home || !path.isAbsolute(home)) throw new Error('Missing operator home.');
  switch (action) {
    case 'replace':
      if (kind !== 'local' || !attempt) throw new Error('Missing local handoff. Run myco server update --target local.');
      return operateServer({ ...optionsFor(home, { local: { native: carriedNative(), log: console.log }, report: console.log }), replacement: attempt }, 'manual');
    case 'apply': return runServerProgram(ownOptions(home, kind), attempt ?? '');
    case 'daily': case 'contact': case 'hint': case 'recover': {
      // Only a run that starts by itself needs the remembered folders: what a person starts keeps that person's own PATH.
      if (kind === 'cloudflare') operatorState(kind).restorePath(home);
      if (attempt !== undefined) {
        const { operatorKick, operatorLog } = operatorState(kind);
        const claimed = withOperatorLock(home, kind, () => {
          const current = operatorKick.read(home);
          if (!current?.failed || String(current.time) !== attempt) return false;
          operatorKick.write(home, { time: current.time, pid: process.pid });
          operatorLog(home, `${action} started`);
          return true;
        });
        if (!claimed) return;
      }
      let failed = true, why: unknown;
      try {
        await operateServer({ ...ownOptions(home, kind), terminal: undefined, report: line => withOperatorLock(home, kind, () => operatorState(kind).operatorLog(home, line)) }, action);
        failed = false;
      }
      catch (error) { why = error; throw error; }
      finally { finishKick(home, kind, failed, why); }
      return;
    }
    default: throw new Error('Unknown server update operation.');
  }
}

export function localAttempt(home: string, kind: Target = 'cloudflare') {
  const { readAttempt, recoveryBlocked, operatorNotice } = operatorState(kind);
  const notice = operatorNotice.read(home);
  if (notice) console.log('  Server update: ' + notice.message);
  if (notice?.blocked && recoveryBlocked(home)) return;
  let job;
  try {
    job = readAttempt(home, 'status');
  } catch (error) {
    if (!(error instanceof UnreadableJournal)) throw error;
    console.log('  Server update: ' + error.message);
    return;
  }
  if (job) console.log(`  Local attempt: ${job.attempt} for request ${job.id}, release ${job.release}. If interrupted, recovery needed. Run myco server update --target ${kind}.`);
}
