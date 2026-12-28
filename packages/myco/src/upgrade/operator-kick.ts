import { selfExec } from '../runtime/self-exec.js';
import { CLAIM_WAIT_MS } from '../server/cloudflare-maintenance.js';
import { WORKER_UPDATE_RETRY_MS } from '../server/cloudflare-worker-update.js';
import { D1_UPDATE_CEILING_MS } from '../server/cloudflare-migration-pacing.js';
import { D1_STATEMENT_TIMEOUT_MS, VECTOR_FILTER_WAIT_MS, OPERATOR_NETWORK_RETRY_BUDGET_MS, peekDeploymentRecord, peekDeploymentRecordPath } from '../server/cloudflare.js';
import { unsettledRequest } from '../server/cloudflare-update-receipt.js';
import fs from 'node:fs';
import { presenceOf } from '../utils/process-presence.js';
import { OperatorBusy, withOperatorLock } from '../runtime/operator-lock.js';
import { operatorState, type Binding, type Target } from '../runtime/operator-state.js';
import { recordStartingJob, spawnDetached, type DetachedSpawn } from '../runtime/spawn-detached.js';

const SETTLEMENT_MS = 10 * D1_STATEMENT_TIMEOUT_MS;
const PREFLIGHT_AND_ACTIVATION_MS = 2 * OPERATOR_NETWORK_RETRY_BUDGET_MS;
export const SERVER_PROGRAM_TIMEOUT_MS = PREFLIGHT_AND_ACTIVATION_MS + VECTOR_FILTER_WAIT_MS + CLAIM_WAIT_MS
  + D1_UPDATE_CEILING_MS + WORKER_UPDATE_RETRY_MS + SETTLEMENT_MS;

/** How often the machine that updates a server looks for a new release, while it is in use. */
const SERVER_LOOK_MS = 15 * 60_000;

export function discoveryDue(binding: Binding, now = Date.now()) {
  return !binding.checked || now < binding.checked || now - binding.checked >= SERVER_LOOK_MS;
}
type Kick = 'helper' | 'daily' | 'hint' | 'contact' | 'recover';

const KICK_FRESH_MS = SERVER_PROGRAM_TIMEOUT_MS;
const RETRY_AFTER_MS = 60_000;
/** The first pause after a run that failed with nothing accepted. */
const UNACCEPTED_PAUSE_MS = 2 * 60_000;
/** The longest a request the server says is waiting is held back after the last failure, however long the pause has grown. */
const ASKED_PAUSE_MS = 15 * 60_000;

export function kickOperator(home: string, reason: Kick, serverUrl?: string, spawn: DetachedSpawn = spawnDetached) {
  for (const kind of ['cloudflare', 'local'] as const) kickTarget(home, kind, reason, serverUrl, spawn);
}

function localAttemptId(home: string, kind: Target) {
  const { readAttempt } = operatorState(kind);
  return readAttempt(home)?.attempt ?? (kind === 'local' ? undefined :
    peekDeploymentRecord(home)?.updateReceipts?.find(unsettledRequest)?.owner);
}

export function kickTarget(home: string, kind: Target, reason: Kick, serverUrl?: string, spawn: DetachedSpawn = spawnDetached) {
  const { command, attemptFile, bindingFile, operatorHome, operatorKick, operatorRecovery, recoveryBlocked } = operatorState(kind);
  try {
    const recorded = kind === 'cloudflare' && fs.existsSync(peekDeploymentRecordPath(home));
    if (!recorded && ![attemptFile, bindingFile].some(file => fs.existsSync(file.file(home)))) return;
    const reserved = withOperatorLock(home, kind, () => {
      if (recoveryBlocked(home)) return;
      const attempt = localAttemptId(home, kind);
      // The server hints only at what it has not accepted yet: someone is waiting, and nothing has changed.
      if (operatorRecovery.waiting(home, attempt, reason === 'hint' ? ASKED_PAUSE_MS : undefined)) return;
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
      const start = spawn(self.path, [...self.args, ...command, reason, home, String(reserved)],
        { cwd: operatorHome(home), requireBreakaway: true });
      if (!start.started || start.contained || !start.pid) throw new Error('Start the update from a terminal on the operator machine.');
      return true;
    } catch (error) {
      finishKick(home, kind, true, error);
      throw error;
    }
  } catch (error) {
    if (!(error instanceof OperatorBusy)) console.error('Server update could not start:', String(error));
  }
}

export function finishKick(home: string, kind: Target, failed: boolean, why?: unknown) {
  const { operatorKick, operatorLog, operatorNotice, operatorRecovery } = operatorState(kind);
  try {
    withOperatorLock(home, kind, () => {
      const current = operatorKick.read(home);
      if (current?.pid !== process.pid) return;
      const note = operatorNotice.read(home);
      if (failed) {
        operatorKick.write(home, { pid: process.pid, time: Date.now(), failed });
        if (note?.blocked) return;
        const key = localAttemptId(home, kind) ?? 'discovery';
        // A pause this run set itself stands. One from before it starts again from now: what is asked for does not wait it out.
        if (!operatorRecovery.setSince(home, key, current.time)) operatorRecovery.delay(home, key, UNACCEPTED_PAUSE_MS);
      } else {
        operatorKick.clear(home);
        operatorRecovery.clear(home);
      }
      const said = why instanceof Error ? why.message.trim().split('\n')[0]!.slice(0, 300) : '';
      operatorLog(home, failed ? `Failed. ${said || note?.message || `Run myco server update --target ${kind} for details.`}` : 'Finished.');
    });
  } catch (error) { console.error('Could not record the operator result:', String(error)); }
}
