import { z } from 'zod';
import { RELEASE_CHANNELS } from '@goondocks/myco-shared/member-protocol';
import { attemptResultSql, type Identity, operatorSnapshotSql, renderOperatorSql, requestTablesSql, servingRelease, type OperatorSql } from '@goondocks/myco-shared/server-update';
import {
  WranglerNotReady, cloudflareCredentialSource, resolveWrangler, wranglerIdentity, ensureCommandDir, D1_STATEMENT_TIMEOUT_MS, queryCloudflareDatabase, readCloudflareDatabase,
  runCloudflareCommand, wranglerJson, type DeploymentRecord, type CloudflareOptions,
} from './cloudflare.js';
import { cloudflareVersionEvidence, soleCloudflareVersion } from './cloudflare-version-evidence.js';
import { OPERATOR_AUTH_TIMEOUT_MS, readCloudflareAnswer, readCloudflarePropagation } from './cloudflare-read.js';
import { cloudflareRunner } from './cloudflare-runner.js';
import type { LifecycleOptions } from './cloudflare-lifecycle.js';
import type { CommandRunner } from './runner.js';

const channel = z.enum(RELEASE_CHANNELS).nullable();
const text = z.string().min(1).nullable();
const snapshot = z.tuple([z.object({
  machineId: text, memberId: text, fingerprint: text, generation: text, servingVersion: text, servingRelease: text,
  configuredChannel: channel, newestRelease: text, revision: z.number().int(), automatic: z.number().int(),
  id: text, attempt: text, predecessor: text, requestedBy: text, protocol: z.number().int().nullable(),
  state: z.enum(['pending', 'accepted']).nullable(), release: text, channel, lookAskedAt: z.number().int().nullable(),
})]);

export function operatorTarget(record: DeploymentRecord) {
  if (!record.url || !record.databaseId || new URL(record.url).protocol !== 'https:') {
    throw new Error('Check the recorded HTTPS address and D1 database id before binding this machine.');
  }
  return { target: 'cloudflare' as const, origin: new URL(record.url).origin, account: record.accountId,
    worker: record.workerName, database: record.databaseId, databaseName: record.databaseName };
}

export class OperatorRefusal extends Error {}

/** Cloudflare can serve the version before for a while after a deploy. */
const RELEASE_WINDOW_MS = 90_000;

/** The release was deployed, and its address had not answered with it yet: nothing to fix, only to look at again. */
export class ReleaseNotAnswering extends Error {
  constructor(release: string, failure?: unknown) {
    super(`${release} is deployed, but the server address has not answered with it yet${failure === undefined ? '' : ` (the last try failed: ${String(failure)})`}. Cloudflare can take a few minutes. Then run myco server update --target cloudflare again to finish.`, { cause: failure });
  }
}

/**
 * What the server answers a signed-in request once its new release serves. After the first answer from that release,
 * Cloudflare can still send a request to the version before, which refuses the newer schema: `old` tells that refusal.
 */
export function afterRelease<T>(release: string, read: () => Promise<T>, old: (error: unknown) => boolean, retry?: LifecycleOptions['readRetry']): Promise<T> {
  return readCloudflarePropagation({ retry, read, windowMs: RELEASE_WINDOW_MS, confirmed: () => true, retryError: old })
    .catch((error: unknown) => { throw old(error) ? new ReleaseNotAnswering(release, error) : error; });
}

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
  if (cloudflareCredentialSource() === 'OAuth login') {
    const identity = await wranglerIdentity(tool, { cwd: configDir, timeoutMs: OPERATOR_AUTH_TIMEOUT_MS }).catch(diagnosis);
    if (!identity?.loggedIn || !identity.accounts) throw new OperatorRefusal('Wrangler did not report an account list. Check wrangler whoami --json.');
    if (!identity.accounts.some(account => account.id === target.account)) {
      throw new OperatorRefusal('Wrong Cloudflare account. Sign in with access to the recorded account.');
    }
    if (!('table' in identity)) {
      const permissions = z.array(z.string()).safeParse(identity.tokenPermissions).data;
      for (const [scope, name] of [['workers_scripts:write', 'Workers'], ['d1:write', 'D1'], ['workers:write', 'Workers storage']] as const) {
        if (!permissions?.includes(scope)) throw new OperatorRefusal(`This login cannot prove permission to edit ${name}. Renew the login with ${scope}.`);
      }
      if (!new URL(target.origin).hostname.endsWith('.workers.dev') && !permissions?.includes('workers_routes:write')) {
        throw new OperatorRefusal('This login cannot edit Worker routes. Renew the login with workers_routes:write.');
      }
    }
  }
  const list = await readCloudflareAnswer(database.readRetry, () => runCloudflareCommand(database, ['d1', 'list', '--json'], OPERATOR_AUTH_TIMEOUT_MS));
  const databases = z.array(z.object({ name: z.string(), uuid: z.string() })).parse(wranglerJson(list.stdout));
  if (!databases.some(db => db.name === target.databaseName && db.uuid === target.database)) {
    throw new OperatorRefusal('The recorded database name and id do not match Cloudflare. Check myco server status.');
  }
  const rows = (command: OperatorSql) => queryCloudflareDatabase({ ...database, sql: renderOperatorSql(command), timeoutMs: D1_STATEMENT_TIMEOUT_MS });
  const traffic = () => soleCloudflareVersion({ ...database, workerName: target.worker });
  const access = operatorAccess(rows, target.origin, options.fetchImpl, { retry: options.readRetry, hosted: true });
  return {
    database, target, traffic,
    ...access,
    async live() {
      const servingVersion = await traffic();
      if (!servingVersion) throw new Error('The server needs one Worker at 100% of traffic.');
      const evidence = await cloudflareVersionEvidence(database, record, servingVersion);
      if (evidence) return { servingVersion, servingRelease: servingRelease(evidence.release) };
      // A secret change makes a Worker version without Myco's message. The code still names its release.
      const release = await access.release();
      if (!release) throw new Error('The server address did not name the serving release.');
      return { servingVersion, servingRelease: servingRelease(release) };
    },
  };
}

export async function operatorRelease(origin: string, fetchImpl = fetch, timeoutMs = OPERATOR_AUTH_TIMEOUT_MS) {
  const response = await fetchImpl(origin + '/health',
    { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
  return response.ok ? z.object({ ok: z.literal(true), release: z.string().min(1) }).safeParse(await response.json()).data?.release : undefined;
}

export function operatorAccess(rows: (command: OperatorSql) => Promise<unknown>, origin: string, fetchImpl = fetch, propagation?: { retry?: LifecycleOptions['readRetry']; hosted?: boolean }) {
  const ask = (command: OperatorSql) => propagation ? readCloudflareAnswer(propagation.retry, () => rows(command)) : rows(command);
  const release = (timeoutMs?: number) => operatorRelease(origin, fetchImpl, timeoutMs);
  return {
    release,
    tracked: async () => z.array(z.unknown()).parse(await ask(requestTablesSql())).length > 0,
    read: async () => snapshot.parse(await ask(operatorSnapshotSql()))[0],
    ended: async (attempt: string) => z.array(z.object({ result: z.string().nullable() })).parse(await ask(attemptResultSql(attempt)))[0]?.result ?? undefined,
    async write(command: OperatorSql | null) {
      if (!command) return undefined;
      return z.array(z.object({ id: z.union([z.string(), z.number()]), generation: z.string().min(1).optional() })).max(1)
        .parse(await rows(command))[0];
    },
    async confirm(expected: string) {
      let failure: unknown;
      const read = async (timeoutMs?: number) => {
        failure = undefined;
        try { return await release(timeoutMs) === expected; }
        catch (error) { failure = error; throw error; }
      };
      const healthy = !propagation ? await read() : await readCloudflarePropagation({
        retry: propagation.retry, read,
        ...(propagation.hosted ? { windowMs: RELEASE_WINDOW_MS } : {}),
        confirmed: value => value,
        retryError: () => true,
      }).catch((error: unknown) => {
        if (propagation.hosted) return false;
        throw error;
      });
      if (healthy) return;
      if (propagation?.hosted) throw new ReleaseNotAnswering(expected, failure);
      throw new Error('The server address did not confirm the requested release.');
    },
  };
}
export type OperatorDatabase = Awaited<ReturnType<typeof operatorDatabase>>;

export async function readOperator(database: CloudflareOptions & { databaseName: string }) {
  return snapshot.parse(await readCloudflareDatabase({ ...database, sql: renderOperatorSql(operatorSnapshotSql()), timeoutMs: D1_STATEMENT_TIMEOUT_MS }))[0];
}

export function observedIdentity(row: Awaited<ReturnType<typeof readOperator>>): Identity | null {
  const { fingerprint, generation, servingVersion, servingRelease } = row;
  if (!fingerprint) return null;
  if (!generation || !servingVersion || !servingRelease) throw new Error('Missing operator identity.');
  return { fingerprint, generation, servingVersion, servingRelease };
}
