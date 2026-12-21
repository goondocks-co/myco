import { z } from 'zod';
import fs from 'node:fs';
import { presenceOf } from '../utils/process-presence.js';
import { CloudflareOperationBusy, withCloudflareOperation } from '../server/cloudflare-operation.js';
import path from 'node:path';
import { openDeploymentRequests, type MemberVerbDeps } from './deployment-reader.js';
import { selfExec } from '../runtime/self-exec.js';
import { CLOUDFLARE_ROLLBACK_COMMAND, CLOUDFLARE_UPDATE_COMMAND, openCloudflareUpdate, unsettledRequest } from '../server/cloudflare-update-receipt.js';
import { peekDeploymentRecord, peekDeploymentRecordPath } from '../server/cloudflare.js';
import type { RunOptions } from '../server/runner.js';
import { outsideRunnerUpdate } from '../runner/update.js';
import { createCloudflareDeployment, type LifecycleOptions } from '../server/cloudflare-lifecycle.js';
import { discoveryDue, operateServer, SERVER_PROGRAM_TIMEOUT_MS, deploySource } from '../upgrade/server-operator.js';
import { OperatorMaintenance, rollbackServer, runServerProgram } from '../upgrade/server-program.js';
import { attemptPresent, bindingFile, operatorNotice, operatorHome, operatorKick, operatorRecovery, operatorLog, readAttempt, recoveryBlocked, UnreadableJournal } from '../runtime/operator-state.js';
import { recordStartingJob, spawnDetached, type DetachedSpawn } from '../runtime/spawn-detached.js';
import { askOnTerminal, type Ask } from '../setup/prompt.js';
import { SERVER_UPDATE_CONSENT_PATH } from '@goondocks/myco-shared/member-protocol';
import { SETTINGS_READ_PATH } from './member-config.js';
import { resolveMycoHome } from '../paths/home.js';

export { ConsentRefused } from '../upgrade/server-operator.js';

type Kick = 'daily' | 'hint' | 'contact' | 'recover';

const KICK_FRESH_MS = SERVER_PROGRAM_TIMEOUT_MS;
const RETRY_AFTER_MS = 60_000;

function localAttemptId(home: string) {
  return readAttempt(home)?.attempt ?? peekDeploymentRecord(home)?.updateReceipts?.find(unsettledRequest)?.owner;
}

export function loginRecovery(home: string, origin: string) {
  const record = peekDeploymentRecord(home);
  if (!record?.url || new URL(record.url).origin !== origin) return;
  const receipt = openCloudflareUpdate(record);
  if (!receipt && !attemptPresent(home) && !record.updateReceipts?.some(unsettledRequest)) return;
  if (receipt?.stage === 'rollback-serving') return `Finish rollback with ${CLOUDFLARE_ROLLBACK_COMMAND}.`;
  if (receipt?.source) return 'Resume the source deployment with make source-deploy COMMIT=<40-hex-commit>.';
  return kickOperator(home, 'recover') ? 'A server update is recovering. Try again when it finishes.'
    : `Finish the server update with ${CLOUDFLARE_UPDATE_COMMAND}.`;
}

export function kickOperator(home: string, reason: Kick | 'helper', serverUrl?: string, spawn: DetachedSpawn = spawnDetached) {
  try {
    if (!attemptPresent(home) && !fs.existsSync(bindingFile.file(home)) && !fs.existsSync(peekDeploymentRecordPath(home))) return;
    const reserved = withCloudflareOperation(home, () => {
      if (recoveryBlocked(home)) return;
      const attempt = localAttemptId(home);
      if (operatorRecovery.waiting(home, attempt)) return;
      if (attempt) reason = 'recover';
      else {
        const binding = bindingFile.read(home);
        if (reason === 'recover' || !binding?.automaticPickup) return;
        if (reason === 'helper') reason = discoveryDue(binding) ? 'daily' : 'contact';
        if (reason === 'daily' ? !discoveryDue(binding) : serverUrl && new URL(serverUrl).origin !== binding.origin) return;
      }
      const prior = operatorKick.read(home);
      const time = Date.now();
      if (prior && time >= prior.time) {
        const age = time - prior.time;
        if (age < RETRY_AFTER_MS || (!prior.failed && age < KICK_FRESH_MS && presenceOf(prior.pid) !== 'absent')) return;
      }
      operatorKick.write(home, { time, pid: process.pid, failed: true });
      return time;
    });
    if (reserved === undefined) return;
    recordStartingJob();
    try {
      const self = selfExec();
      const start = spawn(self.path, [...self.args, 'server', '__operator', reason, home, String(reserved)],
        { cwd: operatorHome(home), requireBreakaway: true });
      if (!start.started || start.contained || !start.pid) throw new Error('Start the update from a terminal on the operator machine.');
      return true;
    } catch (error) {
      finishKick(home, true);
      throw error;
    }
  } catch (error) {
    if (!(error instanceof CloudflareOperationBusy)) console.error('Server update could not start:', String(error));
  }
}

function finishKick(home: string, failed: boolean) {
  try {
    withCloudflareOperation(home, () => {
      const current = operatorKick.read(home);
      if (current?.pid !== process.pid) return;
      const note = operatorNotice.read(home);
      if (failed) {
        operatorKick.write(home, { pid: process.pid, time: Date.now(), failed });
        if (note?.blocked) return;
        const key = localAttemptId(home) ?? 'discovery';
        if (!operatorRecovery.waiting(home, key)) operatorRecovery.delay(home, key);
      } else {
        operatorKick.clear(home);
        operatorRecovery.clear(home);
      }
      operatorLog(home, failed ? `Failed. ${note?.message ?? 'Run myco server update --target cloudflare for details.'}` : 'Finished.');
    });
  } catch (error) { console.error('Could not record the operator result:', String(error)); }
}

function optionsFor(home: string, options: LifecycleOptions, fetchImpl?: MemberVerbDeps['fetch']) {
  const terminal: RunOptions['output'] = process.stdout.isTTY ? (stream, chunk) => { process[stream].write(chunk); } : undefined;
  return { ...options, mycoHome: home, terminal, async settings(origin: string, body = {}) {
    const client = await openDeploymentRequests('registry', { mycoHome: home, fetch: fetchImpl ?? options.fetchImpl }, origin);
    if (!client.ok) throw new Error(client.error.message);
    const result = await client.value.post(SETTINGS_READ_PATH, body);
    if (!result.ok && result.error.code === 'unavailable') throw new OperatorMaintenance(result.error.message);
    if (!result.ok) throw new Error(`${result.error.message} (${result.error.code})`);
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

export function createHostedServer(options: Parameters<typeof createCloudflareDeployment>[0]) {
  return outsideRunnerUpdate(options.mycoHome ?? resolveMycoHome(), () => createCloudflareDeployment(options));
}

export function manualRollback(options: LifecycleOptions & { versionId?: string; message?: string }) {
  return rollbackServer(optionsFor(resolveMycoHome(), options));
}

export function manualUpdate(options: LifecycleOptions, sourceCommit?: string) {
  if (sourceCommit !== undefined) return deploySource(optionsFor(resolveMycoHome(), options), sourceCommit);
  return operateServer({ ...optionsFor(resolveMycoHome(), options), ask: process.stdin.isTTY ? askOnTerminal : undefined }, 'manual');
}

export async function setupOperator(home: string, ask: Ask | undefined, deps: MemberVerbDeps & { cloudflare?: Partial<LifecycleOptions> }) {
  const record = peekDeploymentRecord(home);
  if (!ask && !attemptPresent(home) && !record?.updateReceipts?.some(unsettledRequest)) return;
  if (!record) throw new Error('Cloudflare setup needs the deployment record.');
  const options = optionsFor(home, { ...deps.cloudflare, accountId: record.accountId, fetchImpl: deps.fetch as typeof fetch }, deps.fetch);
  if (!ask) return operateServer(options, 'recover');
  await operateServer({ ...options, ask: async question => await ask(question) ?? 'no' }, 'setup');
}

export async function operatorCommand([action, home, attempt]: string[]) {
  if (!home || !path.isAbsolute(home)) throw new Error('Missing operator home.');
  const options = () => {
    const record = peekDeploymentRecord(home);
    if (!record) throw new Error('Missing Cloudflare deployment record.');
    return optionsFor(home, { accountId: record.accountId, report: console.log });
  };
  switch (action) {
    case 'apply': return runServerProgram(options(), attempt ?? '');
    case 'daily': case 'contact': case 'hint': case 'recover': {
      if (attempt !== undefined) {
        const claimed = withCloudflareOperation(home, () => {
          const current = operatorKick.read(home);
          if (!current?.failed || String(current.time) !== attempt) return false;
          operatorKick.write(home, { time: current.time, pid: process.pid });
          operatorLog(home, `${action} started`);
          return true;
        });
        if (!claimed) return;
      }
      let failed = true;
      try {
        await operateServer({ ...options(), terminal: undefined, report: line => withCloudflareOperation(home, () => operatorLog(home, line)) }, action);
        failed = false;
      }
      finally { finishKick(home, failed); }
      return;
    }
    default: throw new Error('Unknown server update operation.');
  }
}

export function localAttempt(home: string) {
  const notice = operatorNotice.read(home);
  if (notice) console.log('  Server update: ' + notice.message);
  if (notice?.blocked && recoveryBlocked(home)) return;
  let job;
  try { job = readAttempt(home, 'status'); }
  catch (error) {
    if (!(error instanceof UnreadableJournal)) throw error;
    console.log('  Server update: ' + error.message);
    return;
  }
  if (job) console.log(`  Local attempt: ${job.attempt} for request ${job.id}, release ${job.release}. If interrupted, recovery needed. Run myco server update --target cloudflare.`);
}
