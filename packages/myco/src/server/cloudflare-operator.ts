import { z } from 'zod';
import { RELEASE_CHANNELS } from '@goondocks/myco-shared/member-protocol';
import { resolveMycoHome } from '../paths/home.js';
import { attemptFile, bindingFile, readAttempt, requireTarget, pruneOperatorPrograms, type Journal } from '../upgrade/operator-state.js';
import type { CloudflareUpdateReceipt } from './cloudflare-update-receipt.js';
import { reconcileServingSql, reportServerUpdateSql, operatorSnapshotSql, renderOperatorSql, servingRelease, type OperatorSql } from '@goondocks/myco-shared/server-update';
import {
  WranglerNotReady, cloudflareCredentialSource, resolveWrangler, wranglerIdentity, ensureCommandDir, D1_STATEMENT_TIMEOUT_MS, queryCloudflareDatabase,
  runCloudflareCommand, wranglerJson, type DeploymentRecord,
} from './cloudflare.js';
import { cloudflareVersionEvidence, soleCloudflareVersion } from './cloudflare-version-evidence.js';
import { OPERATOR_AUTH_TIMEOUT_MS, readCloudflarePropagation } from './cloudflare-read.js';
import { cloudflareRunner } from './cloudflare-runner.js';
import type { LifecycleOptions } from './cloudflare-lifecycle.js';
import type { CommandRunner } from './runner.js';

const channel = z.enum(RELEASE_CHANNELS).nullable();
const text = z.string().min(1).nullable();
const snapshot = z.tuple([z.object({
  machineId: text, memberId: text, fingerprint: text, generation: text, servingVersion: text, servingRelease: text,
  configuredChannel: channel, newestRelease: text, revision: z.number().int(), automatic: z.number().int(),
  id: text, attempt: text, predecessor: text, protocol: z.number().int().nullable(),
  state: z.enum(['pending', 'accepted']).nullable(), release: text, channel,
})]);

export function operatorTarget(record: DeploymentRecord) {
  if (!record.url || !record.databaseId || new URL(record.url).protocol !== 'https:') {
    throw new Error('Check the recorded HTTPS address and D1 database id before binding this machine.');
  }
  return { target: 'cloudflare' as const, origin: new URL(record.url).origin, account: record.accountId,
    worker: record.workerName, database: record.databaseId, databaseName: record.databaseName };
}

export class OperatorRefusal extends Error {}

function unattendedRunner(raw: CommandRunner = cloudflareRunner()): CommandRunner {
  return { run(command, args, run) {
    if (run?.stdio) throw new Error('Server updates require a noninteractive command.');
    return raw.run(command, args, { timeoutMs: D1_STATEMENT_TIMEOUT_MS, ...run,
      env: { ...(run?.env ?? process.env), CI: 'true', BROWSER: 'none', WRANGLER_SEND_METRICS: 'false' } });
  } };
}

export async function operatorDatabase(record: DeploymentRecord, options: LifecycleOptions) {
  const target = operatorTarget(record);
  if (target.account !== options.accountId) throw new Error('Use the account recorded for this server.');
  const configDir = ensureCommandDir(options.mycoHome);
  const diagnosis = (cause: unknown): never => {
    if (!(cause instanceof WranglerNotReady)) throw cause;
    throw new OperatorRefusal(cause.message, { cause });
  };
  const tool = await resolveWrangler({ runner: unattendedRunner(options.runner), cwd: configDir, mycoHome: options.mycoHome }).catch(diagnosis);
  const database = { ...options, configDir, runner: tool.runner, databaseName: record.databaseName };
  const identity = await wranglerIdentity(tool, { cwd: configDir, timeoutMs: OPERATOR_AUTH_TIMEOUT_MS }).catch(diagnosis);
  if (!identity?.loggedIn || !identity.accounts) throw new OperatorRefusal('Wrangler did not report an account list. Check wrangler whoami --json.');
  if (!identity.accounts.some(account => account.id === target.account)) {
    throw new OperatorRefusal('Wrong Cloudflare account. Sign in with access to the recorded account.');
  }
  if (cloudflareCredentialSource() === 'OAuth login') {
    const permissions = z.array(z.string()).safeParse(identity.tokenPermissions).data;
    for (const [scope, name] of [['workers_scripts:write', 'Workers'], ['d1:write', 'D1'], ['workers:write', 'Workers storage']] as const) {
      if (!permissions?.includes(scope)) throw new OperatorRefusal(`This login cannot prove permission to edit ${name}. Renew the login with ${scope}.`);
    }
    if (!new URL(target.origin).hostname.endsWith('.workers.dev') && !permissions?.includes('workers_routes:write')) {
      throw new OperatorRefusal('This login cannot edit Worker routes. Renew the login with workers_routes:write.');
    }
  }
  const list = await runCloudflareCommand(database, ['d1', 'list', '--json'], OPERATOR_AUTH_TIMEOUT_MS);
  const databases = z.array(z.object({ name: z.string(), uuid: z.string() })).parse(wranglerJson(list.stdout));
  if (!databases.some(db => db.name === target.databaseName && db.uuid === target.database)) {
    throw new OperatorRefusal('The recorded database name and id do not match Cloudflare. Check myco server status.');
  }
  const rows = (command: OperatorSql) => queryCloudflareDatabase({ ...database, sql: renderOperatorSql(command), timeoutMs: D1_STATEMENT_TIMEOUT_MS });
  const traffic = () => soleCloudflareVersion({ ...database, workerName: target.worker });
  return {
    database, target, traffic,
    read: async () => snapshot.parse(await rows(operatorSnapshotSql()))[0],
    async write(command: OperatorSql | null) {
      if (!command) return undefined;
      return z.array(z.object({ id: z.union([z.string(), z.number()]), generation: z.string().min(1).optional() })).max(1)
        .parse(await rows(command))[0];
    },
    async live() {
      const servingVersion = await traffic();
      if (!servingVersion) throw new Error('The server needs one Worker at 100% of traffic.');
      const evidence = await cloudflareVersionEvidence(database, record, servingVersion);
      if (!evidence) throw new Error('Cloudflare did not confirm the serving release.');
      return { servingVersion, servingRelease: servingRelease(evidence.release) };
    },
    async confirm(release: string) {
      const healthy = await readCloudflarePropagation({
        retry: options.readRetry,
        read: async timeoutMs => {
          const response = await (options.fetchImpl ?? fetch)(target.origin + '/health',
            { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
          return response.ok && z.object({ ok: z.literal(true), release: z.literal(release) }).safeParse(await response.json()).success;
        },
        confirmed: value => value,
        retryError: () => true,
      });
      if (!healthy) throw new Error('The server address did not confirm the requested release.');
    },
  };
}
export type OperatorDatabase = Awaited<ReturnType<typeof operatorDatabase>>;

export async function abandonAttempt(db: OperatorDatabase, held: Pick<Journal, 'id' | 'attempt' | 'generation'>) {
  const result = await db.write(reportServerUpdateSql(held, { result: 'abandoned', reason: 'abandoned' }, Date.now()));
  if (!result && (await db.read()).attempt === held.attempt) throw new Error('Rollback result unconfirmed. Run myco server status.');
}

export async function reconcileServing(db: OperatorDatabase, held: Awaited<ReturnType<OperatorDatabase['read']>>, version: string) {
  if (!held.fingerprint || !held.generation || !held.servingRelease || !held.servingVersion) throw new Error('Missing operator identity.');
  const live = await db.live();
  if (live.servingVersion !== version || !await db.write(reconcileServingSql({
    fingerprint: held.fingerprint, generation: held.generation, servingRelease: held.servingRelease, servingVersion: held.servingVersion,
  }, live))) throw new Error('Could not confirm the new serving identity. Check myco server status.');
}

export async function prepareOperatorRollback(record: DeploymentRecord, options: LifecycleOptions, receipt?: CloudflareUpdateReceipt) {
  const home = options.mycoHome ?? resolveMycoHome();
  const job = readAttempt(home);
  const binding = bindingFile.read(home);
  if (!binding && !job) return;
  if (job) requireTarget(job, operatorTarget(record));
  if (!binding) throw new Error('Restore the operator binding before rollback.');
  requireTarget(binding, operatorTarget(record));
  const db = await operatorDatabase(record, options);
  const row = await db.read();
  if (row.fingerprint !== binding.fingerprint || row.generation !== binding.generation) throw new Error('Another machine holds this server.');
  if (row.state === 'accepted') {
    if (!row.id || !row.attempt || row.attempt !== receipt?.owner || row.predecessor !== receipt.predecessor ||
        row.release !== receipt.release || (job && (job.attempt !== row.attempt || job.id !== row.id))) {
      throw new Error('Rollback needs the receipt for the accepted update. Run myco server status.');
    }
    const held = { generation: row.generation, attempt: row.attempt, id: row.id };
    return async () => {
      await abandonAttempt(db, held);
      if (job) attemptFile.clear(home);
      pruneOperatorPrograms(home);
    };
  }
  if (job) throw new Error('Finish the pending update before rollback.');
  return (version: string) => reconcileServing(db, row, version);
}
