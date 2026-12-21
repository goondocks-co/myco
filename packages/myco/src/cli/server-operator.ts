import { z } from 'zod';
import fs from 'node:fs';
import { presenceOf } from '../utils/process-presence.js';
import { CloudflareOperationBusy, withCloudflareOperation } from '../server/cloudflare-operation.js';
import path from 'node:path';
import { openDeploymentRequests, type MemberVerbDeps } from './deployment-reader.js';
import { unsettledRequest } from '../server/cloudflare-update-receipt.js';
import { peekDeploymentRecord, peekDeploymentRecordPath } from '../server/cloudflare.js';
import type { LifecycleOptions } from '../server/cloudflare-lifecycle.js';
import { discoveryDue, operateServer, SERVER_PROGRAM_TIMEOUT_MS, deploySource } from '../upgrade/server-operator.js';
import { rollbackServer, runServerProgram } from '../upgrade/server-program.js';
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

export function kickOperator(home: string, reason: Kick, serverUrl?: string, spawn: DetachedSpawn = spawnDetached) {
  try {
    if (!attemptPresent(home) && !fs.existsSync(bindingFile.file(home)) && !fs.existsSync(peekDeploymentRecordPath(home))) return;
    const reserved = withCloudflareOperation(home, () => {
      if (recoveryBlocked(home)) return;
      const attempt = readAttempt(home)?.attempt ?? peekDeploymentRecord(home)?.updateReceipts?.find(unsettledRequest)?.owner;
      if (operatorRecovery.waiting(home, attempt)) return;
      if (attempt) reason = 'recover';
      else {
        const binding = bindingFile.read(home);
        if (reason === 'recover' || !binding?.automaticPickup) return;
        if ((reason === 'daily' || reason === 'contact') && discoveryDue(binding)) reason = 'daily';
        else if (reason === 'daily' || (serverUrl && new URL(serverUrl).origin !== binding.origin)) return;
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
    const start = spawn(process.execPath, ['server', '__operator', reason, home, String(reserved)],
      { cwd: operatorHome(home), requireBreakaway: true });
    if (!start.started || start.contained || !start.pid) {
      withCloudflareOperation(home, () => operatorLog(home, `${reason} could not start`));
      throw new Error('Start the update from a terminal on the operator machine.');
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
      if (failed) operatorKick.write(home, { pid: process.pid, time: Date.now(), failed });
      else operatorKick.clear(home);
      const note = operatorNotice.read(home);
      if (note?.blocked) return;
      operatorLog(home, failed ? `Failed. ${note?.message ?? 'Run myco server update --target cloudflare for details.'}` : 'Finished.');
    });
  } catch (error) { console.error('Could not record the operator result:', String(error)); }
}

function optionsFor(home: string, options: LifecycleOptions, fetchImpl?: MemberVerbDeps['fetch']) {
  return { ...options, mycoHome: home, async settings(origin: string, body = {}) {
    const client = await openDeploymentRequests('registry', { mycoHome: home, fetch: fetchImpl ?? options.fetchImpl }, origin);
    if (!client.ok) throw new Error(client.error.message);
    const result = await client.value.post(SETTINGS_READ_PATH, body);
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

export function manualRollback(options: LifecycleOptions & { versionId?: string; message?: string }) {
  return rollbackServer(optionsFor(resolveMycoHome(), options));
}

export function manualUpdate(options: LifecycleOptions, sourceCommit?: string) {
  if (sourceCommit !== undefined) return deploySource(optionsFor(resolveMycoHome(), options), sourceCommit);
  return operateServer({ ...optionsFor(resolveMycoHome(), options), ask: process.stdin.isTTY ? askOnTerminal : undefined }, 'manual');
}

export async function setupOperator(home: string, ask: Ask, deps: MemberVerbDeps & { cloudflare?: Partial<LifecycleOptions> }) {
  const record = peekDeploymentRecord(home);
  if (!record) throw new Error('Cloudflare setup needs the deployment record.');
  const options = optionsFor(home, { ...deps.cloudflare, accountId: record.accountId, fetchImpl: deps.fetch as typeof fetch }, deps.fetch);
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
      try { await operateServer(options(), action); failed = false; }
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
