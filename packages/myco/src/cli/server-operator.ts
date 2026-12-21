import path from 'node:path';
import { openDeploymentRequests, type MemberVerbDeps } from './deployment-reader.js';
import { peekDeploymentRecord } from '../server/cloudflare.js';
import type { LifecycleOptions } from '../server/cloudflare-lifecycle.js';
import { operateServer } from '../upgrade/server-operator.js';
import { runServerProgram } from '../upgrade/server-program.js';
import { attemptFile, bindingFile, operatorNotice, operatorHome } from '../upgrade/operator-state.js';
import { recordStartingJob, spawnDetached } from '../runtime/spawn-detached.js';
import { askOnTerminal, type Ask } from '../setup/prompt.js';
import { SETTINGS_READ_PATH } from './member-config.js';
import { resolveMycoHome } from '../paths/home.js';

type Kick = 'daily' | 'hint' | 'contact' | 'recover';

export function kickOperator(home: string, reason: Kick, serverUrl?: string) {
  try {
    if (attemptFile.read(home)) reason = 'recover';
    else {
      if (reason === 'recover') return;
      const binding = bindingFile.read(home);
      if (!binding?.automaticPickup || (serverUrl && new URL(serverUrl).origin !== binding.origin)) return;
    }
    recordStartingJob();
    const start = spawnDetached(process.execPath, ['server', '__operator', reason, home],
      { cwd: operatorHome(home), requireBreakaway: true });
    if (!start.started || start.contained) throw new Error('Start the update from a terminal on the operator machine.');
  } catch (error) { console.error('Server update could not start:', String(error)); }
}

function optionsFor(home: string, options: LifecycleOptions, fetchImpl?: MemberVerbDeps['fetch']) {
  return { ...options, mycoHome: home, async settings(origin: string, body = {}) {
    const client = await openDeploymentRequests('registry', { mycoHome: home, fetch: fetchImpl ?? options.fetchImpl }, origin);
    if (!client.ok) throw new Error(client.error.message);
    const result = await client.value.post(SETTINGS_READ_PATH, body);
    if (!result.ok) throw new Error(result.error.message);
    if (result.value.persisted !== true) throw new Error('The server did not confirm the authenticated settings request.');
    return result.value;
  } };
}

export function manualUpdate(options: LifecycleOptions) {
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
  const record = peekDeploymentRecord(home);
  if (!record) throw new Error('Missing Cloudflare deployment record.');
  const options = optionsFor(home, { accountId: record.accountId, report: console.log });
  switch (action) {
    case 'apply': return runServerProgram(options, attempt ?? '');
    case 'daily': case 'contact': case 'hint': case 'recover': return operateServer(options, action);
    default: throw new Error('Unknown server update operation.');
  }
}

export function localAttempt(home: string) {
  const notice = operatorNotice.read(home);
  if (notice) console.log('  Server update: ' + notice.message);
  const job = attemptFile.read(home);
  if (job) console.log(`  Local attempt: ${job.attempt} for request ${job.id}, release ${job.release}. If interrupted, recovery needed. Run myco server update --target cloudflare.`);
}
