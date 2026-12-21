/**
 * The Cloudflare Deployment lifecycle, orchestrated: what `myco server
 * <verb> --target cloudflare` runs. Every step is a primitive from
 * `cloudflare.js`, every fact lands in the deployment record, and the deploy
 * config is rendered from the record — the record is written before the first
 * deploy so a failure mid-create leaves a record naming what exists.
 *
 * Deploys run from a staged directory this binary writes, never from a
 * repository checkout: the Worker bundle, the dashboard and the migration
 * files are all artifacts the binary carries. Node and wrangler are the only
 * prerequisites, and only on the operator's own machine.
 */
import { holdCloudflareWrappingKey, cloudflareWrappingKeyLine } from './cloudflare-wrapping-key.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { backupCredentialNotice, backupCredentialObservation } from '@myco/server/backup-credential.js';
import nodeFs from 'node:fs';
const { mkdtempSync, rmSync } = nodeFs;
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  assertWranglerReady, decorateWranglerRunner, operationWranglerRunner,
  CloudflareAuthenticationError,
  isCloudflareAuthenticationRefusal,
  ensureCommandDir,
  cloudflareStatus,
  deploymentRecordPath,
  peekDeploymentRecordPath,
  deleteWorker,
  deployWorker,
  rollbackWorker,
  ensureBucket,
  ensureDatabase,
  ensureSecretsStore,
  ensureVectorIndex,
  accountResourceNames,
  findSecretsStore,
  peekDeploymentRecord,
  deployedWorkerSecretNames,
  putStoreSecret,
  putWorkerSecretValue,
  missingDeploymentRecordMessage,
  operatorLogin,
  readDeploymentRecord,
  storeSecretNames,
  workerSecretNames,
  writeDeploymentRecord,
  type CloudflareOptions,
  type DeploymentRecord,
} from './cloudflare.js';
import { stageCloudflareClaimedMigrations, stageCloudflareDeploy } from './cloudflare-stage.js';
import { renderDeployConfig } from './deploy-config.js';
import { cloudflareResources } from './cloudflare-resources.js';
import { bindingFile, requireTarget } from '../runtime/operator-state.js';
import { resolveMycoHome } from '../paths/home.js';
import { observedIdentity, operatorTarget, readOperator } from './cloudflare-operator.js';
import { finishServing } from './cloudflare-serving.js';
import { REQUEST_SCHEMA, type Identity } from '@goondocks/myco-shared/server-update';
import { cloudflareOperation } from './cloudflare-operation.js';
import { applyCloudflareSchema, migrationRefused } from './cloudflare-schema.js';
import { schemaStopLines, SchemaUpdateStopped, workerSchemaEvidence, type OverloadRetry, type SchemaStop, type WorkerLeft } from './cloudflare-migration-pacing.js';
import { getPluginVersion } from '../version.js';
import type { CommandRunner } from './runner.js';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { CloudflareWorkerUpdate, WorkerUpdateStopped, type WorkerRetry } from './cloudflare-worker-update.js';
import { CloudflareUploads } from './cloudflare-upload.js';
import {
  CLOUDFLARE_STATUS_COMMAND, CloudflareMaintenanceRefused, cloudflareMaintenanceLine, observeCloudflareMaintenance,
  peopleUnplaced, readCloudflareMaintenance, refuseCloudflareClaim, releaseCloudflareClaim, takeCloudflareClaim, type MaintenanceDatabase, requireCloudflareUpdateDatabase,
} from './cloudflare-maintenance.js';
import { cloudflareTraffic, cloudflareVersionEvidence, cloudflareVersionMessage, confirmCloudflareActivation, recordCloudflareVersion, soleCloudflareVersion, workerVersionId } from './cloudflare-version-evidence.js';
import { PEOPLE_UNPLACED, placeHostedPeople, placeUnservedPeople, type PlacementOperator } from './cloudflare-placement.js';
import { beginCloudflareUpdate, cloudflareClaimRestore, continueClaimedCloudflareUpdate, requireCloudflareUpdateState } from './cloudflare-claimed-update.js';
import { cloudflareClaimExit, closedCloudflareUpdate, CLOUDFLARE_ROLLBACK_COMMAND, CLOUDFLARE_UPDATE_COMMAND,
  MANUAL_CLAIM_RECOVERY, openCloudflareUpdate, saveCloudflareUpdate, type CloudflareUpdateReceipt } from './cloudflare-update-receipt.js';

export { DEPLOY_CONFIG_NAME } from './cloudflare-stage.js';

export interface LifecycleOptions extends Omit<CloudflareOptions, 'configFile' | 'configDir'> {
  mycoHome?: string;
  /** Probe the configured CPU allowance once, even after a recorded refusal. */
  cpuLimit?: boolean;
  admission?: { attempt: string; confirmOrigin: () => Promise<void> };
  sourceDeploy?: boolean;
  observed?: Identity | null;
  /** Where the lifecycle says where it is, as it gets there. */
  report?: (line: string) => void;
  /** How an overloaded D1 is waited out between migration attempts. */
  overloadRetry?: OverloadRetry;
  /** Clock and backoff for the bounded Worker upload and activation retries. */
  workerRetry?: WorkerRetry;
  /** Clock and wait for post-deploy observations. */
  readRetry?: WorkerRetry;
  /** Clock and wait for live runner leases blocking a claim. */
  claimRetry?: WorkerRetry;
  fetchImpl?: typeof fetch;
  /** How people are placed over D1's query API; the operator's own login where this is not given. */
  placement?: Partial<PlacementOperator>;
}

/** Admit the held Deployment's account before a lifecycle command can reach a provider. */
function lifecycleOperation<Options extends LifecycleOptions, Result>(
  verb: 'create' | 'update' | 'rollback' | 'status' | 'destroy',
  operation: (options: Options, record: DeploymentRecord | null) => Promise<Result>,
): (options: Options) => Promise<Result> {
  const admitted = async (supplied: Options) => {
    const options = { ...supplied, runner: operationWranglerRunner(supplied.runner) };
    const record = verb === 'status' ? peekDeploymentRecord(options.mycoHome) : readDeploymentRecord(options.mycoHome);
    if (record !== null && options.accountId !== record.accountId) {
      const label = verb === 'create' || verb === 'update' ? 'schema update' : verb;
      throw new Error(`${label} refused: selected account does not match the deployment record`);
    }
    return operation(options, record);
  };
  return verb === 'status' ? admitted : cloudflareOperation(admitted);
}

/**
 * Stage this record's deploy directory and answer the options every wrangler
 * command in the deploy runs under. One render, so the config a deploy reads
 * and the record it came from can never describe different deployments.
 */
function staged(record: DeploymentRecord, options: LifecycleOptions): CloudflareOptions {
  const stage = stageCloudflareDeploy(record, options.mycoHome);
  return { ...options, configDir: stage.dir, configFile: stage.configFile };
}

/**
 * Where a command that names its own resource runs.
 *
 * Wrangler walks UP from its working directory looking for a configuration, so
 * running these from wherever the operator happens to stand can pick up a
 * checkout's `wrangler.toml` — the second config source this target no longer
 * has. This directory is the binary's own, holds no configuration, and is on
 * disk before any command is pointed at it.
 */
function bareCommand(options: LifecycleOptions): CloudflareOptions {
  return { ...options, configDir: ensureCommandDir(options.mycoHome) };
}

const placementOperator = (options: LifecycleOptions): PlacementOperator =>
  ({ login: options.placement?.login ?? operatorLogin(bareCommand(options)), report: options.report, ...options.placement });

/**
 * What every verb here needs before it runs anything, checked once, first.
 *
 * The first command a fresh machine runs is the one that reports the machine's
 * state — as wrangler's own message about a missing environment variable, or as
 * a version `npx` fetched to answer with. Both are refused by name instead, and
 * the check runs in the directory the commands run in, so what it clears is
 * what they get.
 */
async function preflight(options: LifecycleOptions): Promise<void> {
  options.runner = await assertWranglerReady({
    ...(options.runner === undefined ? {} : { runner: options.runner }),
    cwd: ensureCommandDir(options.mycoHome), mycoHome: options.mycoHome,
    ...(options.report === undefined ? {} : { report: options.report }),
  });
}

export interface CreateResult {
  record: DeploymentRecord;
  createdResources: string[];
  versionId: string | null;
}

/** One thing `create` would do: a resource or a secret created or kept as it is, the migrations applied, the Worker deployed. */
export interface PlannedStep { kind: string; name: string; displayName?: string; action: 'create' | 'reuse' | 'apply' | 'deploy' }

export interface CreatePlan {
  accountId: string;
  steps: PlannedStep[];
  /** Each binding the Worker's configuration declares, as `<kind> <binding>`. */
  bindings: string[];
  /** The address the Deployment is reached at: the named URL, the recorded one, or the Worker's workers.dev address. */
  url: string;
}

/**
 * What `create` would do, without doing any of it: every resource and secret, created or kept, and every binding the
 * Worker's configuration declares. It asks Cloudflare only what exists (lists and `whoami`) and writes nothing there;
 * the configuration is rendered on this machine alone.
 */
export async function planCloudflareDeployment(options: LifecycleOptions & { url?: string }): Promise<CreatePlan> {
  options = { ...options };
  // Wrangler runs in a directory of its own outside the home, removed afterwards, so a plan leaves the home as it found it.
  const configDir = mkdtempSync(path.join(tmpdir(), 'myco-cloudflare-plan-'));
  try {
    options.runner = await assertWranglerReady({
      ...(options.runner === undefined ? {} : { runner: options.runner }), cwd: configDir, mycoHome: options.mycoHome,
      ...(options.report === undefined ? {} : { report: options.report }),
    });
    return await planIn(options, configDir);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

async function planIn(options: LifecycleOptions & { url?: string }, configDir: string): Promise<CreatePlan> {
  const existing = peekDeploymentRecord(options.mycoHome);
  const resources = cloudflareResources(existing ?? {});
  const bare: CloudflareOptions = { ...options, configDir };
  const held = await accountResourceNames(bare);
  const step = (kind: string, name: string, kept: boolean): PlannedStep => ({ kind, name, action: kept ? 'reuse' : 'create' });
  const storeId = existing?.storeId ?? await findSecretsStore(bare);
  const storeSecrets = storeId === null ? [] : await storeSecretNames({ ...bare, storeId });
  const workerSecrets = await deployedWorkerSecretNames({ ...bare, workerName: resources.workerName }) ?? [];
  const steps: PlannedStep[] = [
    step('vectorize index', resources.vectorIndexName, held.vectorIndexes.includes(resources.vectorIndexName)),
    step('d1 database', resources.databaseName, existing?.databaseId !== undefined || held.databases.includes(resources.databaseName)),
    step('r2 bucket', resources.bucketName, held.buckets.includes(resources.bucketName)),
    step('r2 bucket', resources.recoveryBucketName, held.buckets.includes(resources.recoveryBucketName)),
    { ...step('secrets store', 'account secrets store', storeId !== null), displayName: storeId ?? 'account store' },
    step('store secret', resources.wrapKeySecretName, storeSecrets.includes(resources.wrapKeySecretName)),
    { kind: 'd1 migrations', name: resources.databaseName, action: 'apply' },
    { kind: 'worker', name: resources.workerName, action: 'deploy' },
    step('worker secret', 'SESSION_SECRET', workerSecrets.includes('SESSION_SECRET')),
  ];
  const planned: DeploymentRecord = {
    accountId: options.accountId, workerName: resources.workerName, databaseName: resources.databaseName, bucketName: resources.bucketName,
    vectorIndexName: resources.vectorIndexName, wrapKeySecretName: resources.wrapKeySecretName, recoveryBucketName: resources.recoveryBucketName,
    versionId: null, deployedAt: new Date(0).toISOString(), databaseId: existing?.databaseId ?? '00000000-0000-0000-0000-000000000000',
    storeId: storeId ?? '0'.repeat(32), ...(options.url ?? existing?.url ? { url: (options.url ?? existing?.url)! } : {}),
  };
  const config = Bun.TOML.parse(renderDeployConfig(planned, peekDeploymentRecordPath(options.mycoHome))) as Record<string, unknown>;
  const list = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value as Array<Record<string, unknown>> : []);
  const bindings = [
    ...list(config.d1_databases).map((b) => `d1 ${String(b.binding)}`),
    ...list(config.r2_buckets).map((b) => `r2 ${String(b.binding)}`),
    ...list(config.vectorize).map((b) => `vectorize ${String(b.binding)}`),
    ...(config.ai !== undefined ? [`ai ${String((config.ai as Record<string, unknown>).binding)}`] : []),
    ...list((config.durable_objects as Record<string, unknown> | undefined)?.bindings).map((b) => `durable object ${String(b.name)} (${String(b.class_name)})`),
    ...list(config.secrets_store_secrets).map((b) => `secrets store ${String(b.binding)}`),
    ...list(config.ratelimits).map((b) => `rate limit ${String(b.name)}`),
    ...list((config.triggers as Record<string, unknown> | undefined)?.crons).map((c) => `cron ${String(c)}`),
    ...Object.keys((config.vars as Record<string, unknown> | undefined) ?? {}).map((name) => `var ${name}`),
  ];
  return { accountId: options.accountId, steps, bindings, url: options.url ?? existing?.url ?? `https://${resources.workerName}.<your workers.dev subdomain>` };
}

/**
 * A new database over a bucket that already exists would know none of that bucket's objects. Read before anything is
 * created, so a refusal leaves nothing behind and a re-run of a half-finished create, whose record names its database,
 * never comes here.
 */
async function refuseUnclaimedBucket(options: LifecycleOptions, bare: CloudflareOptions, resources: { databaseName: string; bucketName: string }): Promise<void> {
  const held = await accountResourceNames(bare);
  if (held.databases.includes(resources.databaseName) || !held.buckets.includes(resources.bucketName)) return;
  throw new Error(`R2 bucket ${resources.bucketName} already exists, but no D1 database ${resources.databaseName} does, so a new database would not know the objects in it. Nothing was created. If this Deployment should use that bucket, run: myco server create --target cloudflare --account-id ${options.accountId} --adopt-bucket. If those objects belong to another Deployment, leave them there and give this one its own bucketName in the deployment record.`);
}

async function authorizedIdentity(database: MaintenanceDatabase, record: DeploymentRecord) {
  const row = await readOperator(database);
  const observed = observedIdentity(row);
  if (observed) {
    const local = bindingFile.read(database.mycoHome ?? resolveMycoHome());
    if (!local || local.generation !== observed.generation || local.fingerprint !== observed.fingerprint ||
        local.machineId !== row.machineId || local.memberId !== row.memberId) throw new Error('Another machine holds this server.');
    requireTarget(local, operatorTarget(record));
  }
  return observed;
}

/**
 * Provision and deploy. Idempotent: every resource is ensured, an existing
 * record's ids are kept, and a re-run converges on the same Deployment —
 * which also makes this the adopt path for resources created by hand.
 */
export const createCloudflareDeployment = lifecycleOperation('create', async (options: LifecycleOptions & { url?: string; adoptBucket?: boolean }, existing): Promise<CreateResult> => {
  await preflight(options);
  const uploads = new CloudflareUploads(options);
  const resources = cloudflareResources(existing ?? {});
  const createdResources: string[] = [];
  const bare = bareCommand(options);
  const db = { ...bare, databaseName: resources.databaseName };
  const pending = existing && openCloudflareUpdate(existing);
  if (pending && pending.operation !== 'create') throw new Error(`Finish the pending update before create. Run ${CLOUDFLARE_UPDATE_COMMAND}.`);
  let checked = existing === null ? undefined : await observeCloudflareMaintenance(db, 'create');
  if (checked?.claim && checked.claim.owner !== pending?.owner) refuseCloudflareClaim(checked, 'create', existing ?? undefined);
  if (checked !== undefined && checked.schema > 0 && checked.schema < SERVER_SCHEMA_VERSION
    && (await cloudflareStatus({ ...bare, workerName: resources.workerName })).deployed) {
    throw new Error(`The serving Deployment needs a schema update before create can continue. Run ${CLOUDFLARE_UPDATE_COMMAND}.`);
  }
  if (existing?.databaseId === undefined && options.adoptBucket !== true) await refuseUnclaimedBucket(options, bare, resources);
  if (existing?.databaseId === undefined) options.report?.('Creating the database…');
  const database = existing?.databaseId !== undefined
    ? { databaseId: existing.databaseId, created: false }
    : await ensureDatabase({ ...bare, databaseName: resources.databaseName });
  if (database.created) createdResources.push(`d1 ${resources.databaseName}`);
  const url = options.url ?? existing?.url;
  let record: DeploymentRecord = {
    accountId: options.accountId, workerName: resources.workerName, databaseName: resources.databaseName,
    bucketName: resources.bucketName, vectorIndexName: resources.vectorIndexName,
    wrapKeySecretName: resources.wrapKeySecretName, recoveryBucketName: resources.recoveryBucketName,
    previousVersionId: null,
    versionId: existing?.versionId ?? null, deployedAt: existing?.deployedAt ?? new Date().toISOString(),
    ...(existing?.release === undefined ? {} : { release: existing.release }),
    ...(existing?.cpuLimitRefusedRelease === undefined ? {} : { cpuLimitRefusedRelease: existing.cpuLimitRefusedRelease }),
    ...(existing?.fleet === undefined ? {} : { fleet: existing.fleet }),
    ...(url === undefined ? {} : { url }), databaseId: database.databaseId,
    ...(existing?.storeId === undefined ? {} : { storeId: existing.storeId }),
    ...(existing?.schemaUpdates === undefined ? {} : { schemaUpdates: existing.schemaUpdates }),
    ...(existing?.workerVersions === undefined ? {} : { workerVersions: existing.workerVersions }),
    ...(existing?.updateReceipts === undefined ? {} : { updateReceipts: existing.updateReceipts }),
  };
  if (database.created) writeDeploymentRecord(record, options.mycoHome);
  const withConfig = staged(record, options);
  options.report?.(database.created
    ? 'Setting up the database. On a new database this takes several minutes; if Cloudflare asks Myco to wait, each wait is reported.'
    : 'Checking the database…');
  const prepare = async (admitted: DeploymentRecord) => {
    options.report?.('Setting up storage, the search index and the key store…');
    if ((await ensureVectorIndex({ ...bare, vectorIndexName: resources.vectorIndexName, report: options.report })).created) createdResources.push(`vectorize ${resources.vectorIndexName}`);
    const bucket = await ensureBucket({ ...bare, bucketName: resources.bucketName });
    if (bucket.created) createdResources.push(`r2 ${resources.bucketName}`);

    // The staging store the Deployment's config binds for a recovery export. It is ensured here with every other
    // resource the config names, and it is never the store the Deployment serves blobs from.
    const staging = await ensureBucket({ ...bare, bucketName: resources.recoveryBucketName });
    if (staging.created) createdResources.push(`r2 ${resources.recoveryBucketName}`);

    const store = existing?.storeId !== undefined
      ? { storeId: existing.storeId, created: false }
      : await ensureSecretsStore(bare);
    if (store.created) createdResources.push('secrets store');
    // The wrapping key is put wherever the store lacks it, a store the account already held included. One the store holds
    // stays: every sealed credential is wrapped with it.
    if (store.created || !(await storeSecretNames({ ...bare, storeId: store.storeId })).includes(resources.wrapKeySecretName)) {
      const value = await holdCloudflareWrappingKey({ mycoHome: options.mycoHome });
      await putStoreSecret({ ...bare, storeId: store.storeId, name: resources.wrapKeySecretName, value });
      createdResources.push(`store secret ${resources.wrapKeySecretName}`);
    }

    const prepared = { ...admitted, storeId: store.storeId };
    writeDeploymentRecord(prepared, options.mycoHome);
    staged(prepared, options);
    return prepared;
  };
  if (!database.created) checked ??= await observeCloudflareMaintenance(db, 'create');
  if (checked?.claim && checked.claim.owner !== pending?.owner) refuseCloudflareClaim(checked, 'create', record);
  const binding = checked && checked.schema >= REQUEST_SCHEMA ? await authorizedIdentity(db, record) : null;
  if (checked && checked.schema >= REQUEST_SCHEMA && checked.schema === SERVER_SCHEMA_VERSION &&
      (pending || binding || (await cloudflareStatus({ ...bare, workerName: record.workerName })).deployed)) {
    const predecessor = pending?.predecessor ?? await soleCloudflareVersion({ ...bare, workerName: record.workerName });
    if (!predecessor) throw new Error('Create needs a confirmed serving Worker.');
    const receipt: CloudflareUpdateReceipt = pending ?? {
      ...await beginCloudflareUpdate(db, record, checked, predecessor, options.report),
      operation: 'create', binding, codeOnly: !await peopleUnplaced(db),
    };
    if (receipt.release !== getPluginVersion()) throw new Error(`Resume create with Myco ${receipt.release}.`);
    const persist = (next: DeploymentRecord) => writeDeploymentRecord(next, options.mycoHome);
    record = saveCloudflareUpdate(record, receipt);
    persist(record);
    const operator = placementOperator(options);
    const result = await continueClaimedCloudflareUpdate({
      ...db, ...options, operator, persist, workerConfig: withConfig, place: placeHostedPeople(operator),
      prepare: async current => {
        const prepared = await prepare(current);
        const worker = new CloudflareWorkerUpdate({ ...withConfig, workerRetry: options.workerRetry, report: options.report });
        const names = await workerSecretNames({ ...withConfig, workerName: record.workerName });
        const install = !names.includes('SESSION_SECRET');
        const uploaded = await uploads.upload(prepared, () => worker.upload(install));
        if (install) createdResources.push('worker secret SESSION_SECRET');
        return { record: uploaded.record, versionId: uploaded.result };
      },
      reportCandidate: id => options.report?.(`Uploaded Worker ${id}.`),
      reportActivation: phase => options.report?.(`Worker activation: ${phase}.`),
      reportPublication: () => options.report?.('Deployment record updated.'),
    }, record, receipt);
    options.report?.(cloudflareWrappingKeyLine(options.mycoHome));
    return { ...result, createdResources };
  }
  record = await applyCloudflareSchema({ ...withConfig, record, freshDatabase: database.created,
    ...(checked === undefined ? {} : { checkedSchema: checked.schema }),
    persist: (next) => writeDeploymentRecord(next, options.mycoHome),
    prepare,
  });
  if (!database.created) {
    await placeUnservedPeople(placementOperator(options), { database: { ...withConfig, databaseName: record.databaseName }, record,
      serving: async () => (await cloudflareStatus({ ...bare, workerName: resources.workerName })).deployed, next: 'run myco server create --target cloudflare' });
  }
  options.report?.('Uploading Myco and starting it…');
  const versionMessage = cloudflareVersionMessage();
  let deployment = await uploads.upload(record, () => deployWorker({ ...withConfig, versionMessage }));
  record = recordCloudflareVersion(deployment.record, deployment.result.versionId);
  let deployed = deployment.result;

  // After the deploy: a secret lands on the live Worker; putting one ahead of a Worker that is not there yet is
  // version-dependent behavior. It is put wherever the Worker lacks it, so a first create that stopped after writing its
  // record gets one on the re-run. One the Worker holds stays: it signs every session.
  const installsSessionSecret = !(await workerSecretNames({ ...withConfig, workerName: resources.workerName })).includes('SESSION_SECRET');
  if (installsSessionSecret) {
    await putWorkerSecretValue({ ...withConfig, workerName: resources.workerName, name: 'SESSION_SECRET', value: randomBytes(32).toString('base64url') });
    createdResources.push('worker secret SESSION_SECRET');
  }

  if (record.url === undefined) {
    if (deployed.url === null) throw new Error('Cloudflare create incomplete: the Worker did not report its origin. Run myco server create --target cloudflare --url <https://worker.account.workers.dev> to finish origin activation.');
    record = { ...record, url: new URL(deployed.url).origin };
    writeDeploymentRecord(record, options.mycoHome);
    const originConfig = staged(record, options);
    deployment = await uploads.upload(record, () => deployWorker({ ...originConfig, versionMessage }));
    record = recordCloudflareVersion(deployment.record, deployment.result.versionId);
    deployed = deployment.result;
  } else if (installsSessionSecret) {
    const versionId = await soleCloudflareVersion({ ...bare, workerName: resources.workerName });
    if (versionId === null) throw new Error(`Cloudflare create could not confirm the Worker after installing its session secret. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
    record = recordCloudflareVersion(record, versionId);
    deployed = { ...deployed, versionId };
  }

  if (existing !== null || !database.created) {
    const after = await confirmCloudflareActivation({ ...withConfig, databaseName: record.databaseName }, {
      workerName: record.workerName, schema: SERVER_SCHEMA_VERSION, next: CLOUDFLARE_STATUS_COMMAND,
    });
    if (after.claim !== null) refuseCloudflareClaim(after, 'create', record);
  }

  record = { ...record, release: getPluginVersion(), versionId: deployed.versionId, deployedAt: new Date().toISOString() };
  writeDeploymentRecord(record, options.mycoHome);
  options.report?.(cloudflareWrappingKeyLine(options.mycoHome));
  return { record, createdResources, versionId: deployed.versionId };
});

/**
 * Upload without activation, migrate, then activate the exact uploaded version.
 *
 * A request in flight finishes on the version that took it. Runs execute on
 * registered runners, which this command never touches.
 */
export interface CloudflareUpdateSummary {
  releaseBefore: string | undefined;
  releaseTarget: string;
  schemaBefore: number | null;
  schemaTarget: number;
  schema: 'not attempted' | 'attempted; outcome unknown' | 'refused: not applied' | 'failed: not applied' | 'applied' | 'unchanged'
    | 'stopped: D1 overloaded' | 'stopped: a migration exceeds D1 limits' | 'stopped: a migration timed out' | 'stopped: the update ran out of time';
  schemaReached?: number;
  /** Why the schema stopped short, and the Worker the update left serving. */
  schemaStop?: { stop: SchemaStop; worker: WorkerLeft };
  claimStop?: string;
  worker: 'not attempted' | 'attempted; outcome unknown' | 'refused: not applied' | 'applied' | WorkerUpdateStopped['outcome'];
  upload: 'not attempted' | 'attempted; outcome unknown' | { versionId: string };
  workerStop?: WorkerUpdateStopped;
  workerSchemaBefore?: number;
  servingBefore?: { versionId: string | null; error?: string };
  record: 'updated' | 'not updated';
  resources: Array<{ operation: string; state: 'attempted; outcome unknown' | 'refused: not applied' | 'applied' | 'already exists' }>;
  recordPath: string;
  bookmark?: string;
}

const STOPPED_SCHEMA = {
  overloaded: 'stopped: D1 overloaded',
  migration_over_limit: 'stopped: a migration exceeds D1 limits',
  migration_timed_out: 'stopped: a migration timed out',
  out_of_time: 'stopped: the update ran out of time',
} as const satisfies Record<SchemaStop['reason'], CloudflareUpdateSummary['schema']>;

/** The same summary is printed for successful and interrupted hosted updates. */
export function cloudflareUpdateLines(summary: CloudflareUpdateSummary): string[] {
  const resultingRelease = summary.worker === 'applied' ? summary.releaseTarget
    : ['not attempted', 'refused: not applied'].includes(summary.worker) ? summary.releaseBefore ?? 'unknown' : 'unknown';
  const resultingSchema = summary.schema === 'applied' ? summary.schemaTarget
    : summary.schemaReached ?? (summary.schema === 'attempted; outcome unknown' || summary.schemaStop !== undefined ? 'unknown' : summary.schemaBefore ?? 'unknown');
  const lines = [
    `Cloudflare update (releases recorded before update or acknowledged by deploy; schemas observed or acknowledged): from ${summary.releaseBefore ?? 'unknown'}/${summary.schemaBefore ?? 'unknown'} to ${resultingRelease}/${resultingSchema}.`,
    `  Schema: ${summary.schema} (target ${summary.schemaTarget}${summary.schemaReached === undefined ? '' : `; live schema ${summary.schemaReached}`}).`,
    `  Worker: ${summary.worker} (target release ${summary.releaseTarget}).`,
    typeof summary.upload === 'string' ? `  Worker upload: ${summary.workerStop?.phase === 'upload' ? summary.workerStop.outcome : summary.upload}.`
      : `  Worker version ${summary.upload.versionId} uploaded ${summary.worker === 'applied' ? 'and activated' : 'without activation'}.`,
    `  Local deployment record: ${summary.record}.`,
    `  Resources: ${summary.resources.length === 0 ? 'no changes attempted' : summary.resources.map((r) => `${r.operation}: ${r.state}`).join('; ')}.`,
    summary.bookmark === undefined ? '  No new recovery bookmark recorded.' : `  Bookmark ${summary.bookmark} recorded in ${summary.recordPath}.`,
  ];
  if (['not attempted', 'refused: not applied'].includes(summary.worker) && ['not attempted', 'unchanged', 'refused: not applied', 'failed: not applied'].includes(summary.schema)
    && summary.upload === 'not attempted' && summary.resources.every((r) => ['already exists', 'refused: not applied'].includes(r.state))) {
    lines.push('Nothing changed in Cloudflare; a rerun is safe. A recorded bookmark is a recovery point, not an applied migration.');
  } else if (summary.claimStop === undefined && summary.workerStop === undefined && (summary.schema.includes('unknown') || summary.worker.includes('unknown') || summary.resources.some((r) => r.state.includes('unknown')))) {
    lines.push('An attempted change has an unknown outcome; run myco server status --target cloudflare before retrying.');
  }
  if (summary.servingBefore !== undefined) {
    lines.push(`  Pre-update serving version: ${summary.servingBefore.versionId ?? 'unproved'}${summary.servingBefore.error === undefined ? '' : ` (${summary.servingBefore.error})`}.`);
    if (summary.servingBefore.versionId === null) lines.push('No earlier serving version was proved; rollback requires myco server rollback --target cloudflare --version <id>.');
  }
  if (summary.schemaStop !== undefined) lines.push(...schemaStopLines(summary.schemaStop.stop, summary.schemaStop.worker, undefined, summary.claimStop !== undefined));
  if (summary.claimStop !== undefined) lines.push(summary.claimStop);
  if (summary.workerStop !== undefined) {
    lines.push(summary.workerStop.message);
  }
  if (summary.claimStop === undefined && summary.worker !== 'applied' && (typeof summary.upload !== 'string' || summary.upload === 'attempted; outcome unknown')) {
    lines.push('Finish the update before editing secrets: run: myco server update --target cloudflare. Wrangler refuses secret edits while the newest Worker version is undeployed.');
  }
  const observedSchema = summary.schemaReached ?? summary.schemaBefore;
  const servingSchema = summary.workerSchemaBefore ?? summary.schemaBefore;
  if (summary.claimStop === undefined && summary.worker !== 'applied' && (summary.schema === 'applied' || (observedSchema !== null && servingSchema !== null && observedSchema > servingSchema))) {
    lines.push('The schema has advanced. The Deployment refuses requests until the Worker lands; members are spooling capture so nothing is lost.');
    if (summary.workerStop?.activationUnconfirmed) lines.push('Activation was not acknowledged and may still have landed. Check: myco server status --target cloudflare');
  }
  if (summary.worker === 'applied' && summary.record === 'not updated') {
    lines.push('The Worker is live; the local record was not updated; rerun myco server update --target cloudflare or check myco server status --target cloudflare.');
  }
  return lines;
}

/** An unbound hand-run may install the request tables or finish the receipt that installs them. */
export function bootstrapCloudflareUpdates(options: LifecycleOptions) {
  return update({ ...options, bootstrapOnly: true });
}

export async function updateCloudflareDeployment(options: LifecycleOptions) {
  const result = await update({ ...options, bootstrapOnly: false });
  if (!result) throw new Error('Missing Cloudflare update result.');
  return result;
}

const update = lifecycleOperation('update', async (options: LifecycleOptions & { bootstrapOnly: boolean }, held):
  Promise<{ versionId: string | null; summary: CloudflareUpdateSummary } | null> => {
  const summary: CloudflareUpdateSummary = {
    releaseBefore: undefined, releaseTarget: getPluginVersion(), schemaBefore: null, schemaTarget: SERVER_SCHEMA_VERSION,
    schema: 'not attempted', worker: 'not attempted', upload: 'not attempted', record: 'not updated', resources: [], recordPath: deploymentRecordPath(options.mycoHome),
  };
  const observeRunner = (runner: CommandRunner): CommandRunner => ({
    async run(command, args, runOptions) {
      const [product, action] = args.slice(2);
      const operation = product === 'r2' && args[4] === 'create' ? `r2 bucket ${args[5]}`
        : product === 'vectorize' && action === 'create' ? `vectorize index ${args[4]}`
        : product === 'vectorize' && action === 'create-metadata-index'
          ? `vectorize filter ${args[args.indexOf('--propertyName') + 1]} on ${args[4]}` : undefined;
      const entry: CloudflareUpdateSummary['resources'][number] | undefined = operation === undefined
        ? undefined : { operation, state: 'attempted; outcome unknown' };
      if (entry !== undefined) summary.resources.push(entry);
      const result = await runner.run(command, args, runOptions);
      if (entry !== undefined) {
        if (result.code === 0) entry.state = 'applied';
        else if (isCloudflareAuthenticationRefusal(result)) entry.state = 'refused: not applied';
        else if (/already (exists|owned)/i.test(result.stdout + result.stderr)) entry.state = 'already exists';
      }
      return result;
    },
  });
  let record = held;
  try {
    if (record === null) throw new Error(`${missingDeploymentRecordMessage(options.mycoHome)} \`myco server create --target cloudflare --account-id <id>\` provisions one.`);
    summary.releaseBefore = record.release;
    summary.workerSchemaBefore = workerSchemaEvidence(record)?.schema;
    await preflight(options);
    options.runner = decorateWranglerRunner(options.runner!, observeRunner);
    const bare = bareCommand(options);
    const database = { ...bare, databaseName: record.databaseName };
    let receipt = openCloudflareUpdate(record);
    const admission = options.admission;
    if (admission && receipt?.owner !== admission.attempt) throw new Error('Missing the admitted update receipt.');
    if (receipt?.operation === 'create') throw new Error('Resume with myco server create --target cloudflare.');
    if (receipt?.requestId && !admission) throw new Error('Resume the accepted request on its operator machine.');
    if (receipt && !!receipt.source !== !!options.sourceDeploy) throw new Error(receipt.source
      ? 'Resume this source deployment with make source-deploy.' : 'Finish the open update before deploying source.');
    const checked = await observeCloudflareMaintenance(database, 'update');
    if (options.bootstrapOnly && checked.schema >= REQUEST_SCHEMA && (receipt?.start ?? REQUEST_SCHEMA) >= REQUEST_SCHEMA) return null;
    const unplaced = checked.schema === SERVER_SCHEMA_VERSION && await peopleUnplaced(database);
    const persist = (next: DeploymentRecord) => {
      writeDeploymentRecord(next, options.mycoHome);
      if ((next.schemaUpdates?.length ?? 0) > (record!.schemaUpdates?.length ?? 0)) summary.bookmark = next.schemaUpdates!.at(-1)!.bookmark;
      record = next;
    };
    if (checked.claim !== null && checked.claim.owner !== receipt?.owner) {
      const restored = record.updateReceipts?.find(entry => entry.owner === checked.claim!.owner && closedCloudflareUpdate(entry));
      if (restored === undefined) refuseCloudflareClaim(checked, 'update', record);
      requireCloudflareUpdateDatabase(checked, record, restored);
      if (checked.schema !== restored.target || restored.candidate === undefined) {
        const next = cloudflareClaimExit(restored, checked.schema, cloudflareClaimRestore(database, record, restored));
        throw new CloudflareMaintenanceRefused(`D1 is at schema ${checked.schema} with an earlier update's claim held. ${next}`);
      }
      if (unplaced) {
        receipt = { ...restored, stage: 'schema-ready', closedAt: undefined };
        persist(saveCloudflareUpdate(record, receipt));
      } else {
        const after = await confirmCloudflareActivation(database, { workerName: record.workerName, versionId: restored.candidate,
          schema: restored.target, next: CLOUDFLARE_UPDATE_COMMAND, claimed: true });
        requireCloudflareUpdateDatabase(after, record, restored);
        await releaseCloudflareClaim(database, restored, { schema: restored.target, next: CLOUDFLARE_UPDATE_COMMAND });
        persist(recordCloudflareVersion({ ...record, versionId: restored.candidate, release: restored.release,
          previousVersionId: restored.predecessor }, restored.candidate, { schema: restored.target, release: restored.release, writeFence: true }));
        options.report?.(`Released the restored claim after confirming Worker ${restored.candidate} at schema ${restored.target}.`);
        return { versionId: restored.candidate, summary: { ...summary, schemaBefore: checked.schema, schema: 'unchanged', worker: 'applied', record: 'updated' } };
      }
    }
    const observe: NonNullable<Parameters<typeof applyCloudflareSchema>[0]['observe']> = ({ phase, before, after, reached }) => {
      summary.schemaBefore ??= before;
      if (reached !== undefined) summary.schemaReached = reached;
      if (phase === 'observed') summary.schema = before === after ? 'unchanged' : 'not attempted';
      else if (phase === 'failed') summary.schema = 'failed: not applied';
      else summary.schema = phase === 'applied' ? 'applied' : 'attempted; outcome unknown';
    };
    let abandoned: CloudflareUpdateReceipt | undefined;
    if (!admission && !options.sourceDeploy && receipt !== undefined && checked.claim === null && (checked.schema === receipt.start || unplaced)
      && ['claim-held', 'fenced', 'bookmarked', 'migrating', 'schema-ready', 'placed', 'activating', 'serving', 'released', 'rollback-serving'].includes(receipt.stage)) {
      requireCloudflareUpdateDatabase(checked, record, receipt);
      abandoned = receipt;
      persist(saveCloudflareUpdate(record, { ...receipt, stage: 'abandoned' }));
      receipt = undefined;
    }
    if (receipt !== undefined && (receipt.release !== summary.releaseTarget || receipt.target !== SERVER_SCHEMA_VERSION)) {
      if (checked.claim !== null || !['prepared', 'uploaded'].includes(receipt.stage)) {
        if (checked.claim !== null && checked.schema === receipt.start) {
          throw new CloudflareMaintenanceRefused(`This update's claim is held at its starting schema ${receipt.start}. Run ${CLOUDFLARE_ROLLBACK_COMMAND}.`);
        }
        throw new CloudflareMaintenanceRefused(`This update must finish with Myco ${receipt.release} serving schema ${receipt.target}. With that release, run ${CLOUDFLARE_UPDATE_COMMAND}.`);
      }
      persist(saveCloudflareUpdate(record, { ...receipt, stage: 'abandoned' }));
      receipt = undefined;
    }
    if (receipt?.stage === 'rollback-serving' && receipt.migrationSent && checked.claim?.owner === receipt.owner
      && checked.schema > receipt.start && checked.schema <= receipt.target) {
      requireCloudflareUpdateDatabase(checked, record, receipt);
      receipt = { ...receipt, reached: checked.schema, stage: 'migrating' };
      persist(saveCloudflareUpdate(record, receipt));
    }
    const resources = cloudflareResources(record);
    let previousVersionId: string | null = receipt?.predecessor ?? null;
    const observePredecessor = async (proveAllocation = false) => {
      summary.servingBefore = { versionId: null };
      const serving = await cloudflareStatus({ ...bare, workerName: resources.workerName, readRetry: options.readRetry });
      if (!serving.deployed) return;
      previousVersionId = proveAllocation
        ? await soleCloudflareVersion({ ...bare, workerName: resources.workerName }) : serving.versionId;
      summary.servingBefore.versionId = previousVersionId;
      if (proveAllocation && previousVersionId === null) {
        throw new Error(`The current Worker traffic allocation is unproved. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
      }
    };
    if (receipt === undefined && checked.schema > 0 && (options.sourceDeploy || checked.schema < SERVER_SCHEMA_VERSION || unplaced)) {
      summary.schemaBefore = checked.schema;
      await observePredecessor(true);
      if (options.sourceDeploy && !previousVersionId) throw new Error('Source deployment needs a confirmed predecessor.');
      if (previousVersionId !== null) {
        receipt = await beginCloudflareUpdate(database, record, checked, previousVersionId, options.report);
        if (options.sourceDeploy) {
          receipt.source = true;
          receipt.operation = 'source';
          receipt.binding = options.observed ?? null;
        }
        if (abandoned?.release === receipt.release && abandoned.target === receipt.target
          && abandoned.predecessor === receipt.predecessor && abandoned.candidate !== undefined) {
          receipt = { ...receipt, candidate: abandoned.candidate, stage: 'uploaded' };
        }
        persist(saveCloudflareUpdate(record, receipt));
      }
    }
    if (options.sourceDeploy && !receipt) throw new Error('Source deployment needs a maintenance claim.');
    if (receipt && receipt.binding === undefined && (options.sourceDeploy || admission)) {
      receipt = { ...receipt, operation: options.sourceDeploy ? 'source' : 'update', binding: options.observed ?? null };
      if (receipt.stage === 'released' || (receipt.stage === 'serving' && !checked.claim)) receipt.stage = 'activating';
      persist(saveCloudflareUpdate(record, receipt));
    }
    if (receipt !== undefined) requireCloudflareUpdateState(record, receipt, checked);
    const withConfig = staged(record, options);
    const workerOptions = { ...withConfig, report: options.report, workerRetry: options.workerRetry };
    const uploads = new CloudflareUploads(options);
    const uploader = new CloudflareWorkerUpdate(workerOptions);
    const upload = async (prepared: DeploymentRecord) => {
      await ensureVectorIndex({ ...bare, vectorIndexName: resources.vectorIndexName, report: options.report });
      await ensureBucket({ ...bare, bucketName: resources.recoveryBucketName });
      summary.upload = 'attempted; outcome unknown';
      const uploaded = await uploads.upload(prepared, () => uploader.upload());
      summary.upload = { versionId: uploaded.result };
      return { record: { ...uploaded.record, recoveryBucketName: resources.recoveryBucketName }, versionId: uploaded.result };
    };
    let uploadedVersion: string | undefined;
    if (receipt !== undefined) {
      summary.servingBefore = { versionId: receipt.predecessor };
      summary.schemaBefore = receipt.start;
      if (receipt.point !== undefined) summary.bookmark = receipt.point.bookmark;
      const advanced = receipt.start === receipt.target ? 'unchanged' : 'applied';
      if (checked.schema === receipt.target) summary.schema = advanced;
      const operator = placementOperator(options);
      const updated = await continueClaimedCloudflareUpdate({
        ...database, ...options, operator, workerConfig: withConfig, persist, observe, prepare: upload,
        confirmOrigin: admission?.confirmOrigin, place: placeHostedPeople(operator),
        reportCandidate: versionId => { summary.upload = { versionId }; },
        reportActivation: phase => { summary.worker = phase; },
        reportPublication: () => { summary.record = 'updated'; },
      }, record, receipt);
      record = updated.record;
      uploadedVersion = updated.versionId;
      summary.schema = advanced;
    } else {
      record = await applyCloudflareSchema({ ...withConfig, record, checkedSchema: checked.schema, persist, observe,
        prepare: async (admitted) => {
          if (summary.servingBefore === undefined) {
            try { await observePredecessor(); }
            catch (error) {
              summary.servingBefore = { versionId: null, error: error instanceof Error ? error.message : String(error) };
            }
          }
          const prepared = { ...admitted, previousVersionId };
          persist(prepared);
          const result = await upload(prepared);
          uploadedVersion = result.versionId;
          const uploaded = recordCloudflareVersion(result.record, result.versionId);
          persist(uploaded);
          return uploaded;
        },
      });
      if (uploadedVersion === undefined) throw new Error('Worker activation refused: no uploaded version');
      await placeUnservedPeople(placementOperator(options), { database: { ...withConfig, databaseName: record.databaseName }, record,
        serving: async () => previousVersionId !== null || summary.servingBefore?.error !== undefined, next: `run ${CLOUDFLARE_UPDATE_COMMAND}` });
      summary.worker = 'attempted; outcome unknown';
      const worker = new CloudflareWorkerUpdate(workerOptions);
      await worker.deploy(uploadedVersion);
      const after = await confirmCloudflareActivation({ ...withConfig, databaseName: record.databaseName }, {
        workerName: record.workerName, versionId: uploadedVersion, schema: SERVER_SCHEMA_VERSION, next: CLOUDFLARE_UPDATE_COMMAND,
      });
      if (after.claim !== null) refuseCloudflareClaim(after, 'update', record);
      summary.worker = 'applied';
      persist(recordCloudflareVersion({
        ...record, previousVersionId: previousVersionId === uploadedVersion ? null : previousVersionId,
        release: summary.releaseTarget, versionId: uploadedVersion, deployedAt: new Date().toISOString(),
      }, uploadedVersion));
      summary.record = 'updated';
      await worker.triggers();
    }
    const backupCheck = backupCredentialNotice(await backupCredentialObservation({ ...bareCommand(options), workerName: record.workerName, readRetry: options.readRetry }), 'update');
    if (backupCheck !== null) options.report?.(backupCheck);
    return { versionId: uploadedVersion, summary };
  } catch (cause) {
    if (cause instanceof CloudflareMaintenanceRefused) throw cause;
    if (cause instanceof WorkerUpdateStopped) {
      summary.workerStop = cause;
      if (cause.phase === 'deploy') summary.worker = cause.outcome;
    }
    if (cause instanceof CloudflareAuthenticationError) {
      if (summary.worker === 'attempted; outcome unknown') summary.worker = 'refused: not applied';
    }
    if (cause instanceof SchemaUpdateStopped && held !== null) {
      const { stop } = cause;
      summary.schema = STOPPED_SCHEMA[stop.reason];
      if (stop.reached === null) delete summary.schemaReached; else summary.schemaReached = stop.reached;
      summary.schemaStop = { stop, worker: { release: held.release, versionId: held.versionId, schema: stop.evidence.workerSchema ?? null } };
    }
    const stopped = record === null ? undefined : openCloudflareUpdate(record);
    if (stopped?.requestId && migrationRefused(cause, stopped)) {
      summary.claimStop = 'Checking the serving Worker and database before releasing the maintenance claim.';
    } else if (record !== null && stopped?.stage === 'migrating') {
      const database = { ...bareCommand(options), databaseName: record.databaseName };
      const live = await readCloudflareMaintenance(database).catch(() => undefined);
      if (live?.claim?.owner === stopped.owner) {
        const exit = cloudflareClaimExit(stopped, live.schema, cloudflareClaimRestore(database, record, stopped));
        const reason = summary.schemaStop?.stop.reason;
        const resumes = reason === 'overloaded' || reason === 'out_of_time';
        const next = live.schema === stopped.target ? `Run ${CLOUDFLARE_UPDATE_COMMAND}.`
          : resumes ? `To carry on${reason === 'overloaded' ? ', wait a few minutes for D1\'s load to settle, then' : ','} run ${CLOUDFLARE_UPDATE_COMMAND}. To give up this update instead: ${exit}`
            : exit;
        summary.claimStop = `The Deployment refuses writes until the maintenance claim is released. D1 is at schema ${live.schema}. ${next}`;
      } else if (live === undefined) {
        summary.claimStop = `The maintenance claim may still hold. Run ${CLOUDFLARE_STATUS_COMMAND} to read the live schema and recovery advice.`;
      }
    }
    for (const line of cloudflareUpdateLines(summary)) options.report?.(line);
    throw cause;
  }
});

/** Return to the provider-observed version from before the latest admitted update attempt. */
export const rollbackCloudflareDeployment = lifecycleOperation('rollback', async (options: LifecycleOptions & { versionId?: string; message?: string; rollbackAttempt?: string }, record): Promise<{ versionId: string }> => {
  if (record === null) throw new Error(`${missingDeploymentRecordMessage(options.mycoHome)} Nothing to roll back.`);
  await preflight(options);
  const bare = bareCommand(options);
  const database = { ...bare, databaseName: record.databaseName };
  const state = await observeCloudflareMaintenance(database, 'rollback');
  const pendingRollback = record.updateReceipts?.slice().reverse().find(entry => !entry.settled && (options.rollbackAttempt ? entry.owner === options.rollbackAttempt : entry.stage === 'rollback-serving'));
  let receipt = state.claim === null ? pendingRollback : record.updateReceipts?.find(entry => entry.owner === state.claim!.owner);
  if (state.claim !== null && receipt === undefined) refuseCloudflareClaim(state, 'rollback');
  if ((options.rollbackAttempt || receipt?.requestId) && options.rollbackAttempt !== receipt?.owner) throw new Error('Rollback requires the accepted update receipt.');
  const { schema } = state;
  if (receipt !== undefined) {
    requireCloudflareUpdateDatabase(state, record, receipt);
    if (schema !== receipt.start) {
      let next = cloudflareClaimExit(receipt, schema, cloudflareClaimRestore(database, record, receipt));
      if (schema === receipt.target && receipt.candidate !== undefined) {
        const traffic = await cloudflareTraffic({ ...bare, workerName: record.workerName });
        next = traffic.versionId === receipt.candidate || (!closedCloudflareUpdate(receipt) && traffic.versionId === receipt.predecessor)
          ? `Run ${CLOUDFLARE_UPDATE_COMMAND}.` : `Cloudflare reports ${traffic.description}. ${MANUAL_CLAIM_RECOVERY}`;
      }
      throw new Error(`D1 is at schema ${schema} and this claim belongs to an update from schema ${receipt.start}. ${next}`);
    }
    if (options.versionId !== undefined && options.versionId.toLowerCase() !== receipt.predecessor) {
      throw new Error(`The held claim requires Worker ${receipt.predecessor}. Run ${CLOUDFLARE_ROLLBACK_COMMAND}.`);
    }
  } else if (openCloudflareUpdate(record) !== undefined) {
    throw new Error(`Cloudflare rollback refused because an update is pending on this machine. Run ${CLOUDFLARE_UPDATE_COMMAND}.`);
  }

  const targetVersion = receipt?.predecessor ?? options.versionId ?? record.previousVersionId;
  if (!targetVersion) throw new Error('Cloudflare rollback refused: no earlier serving version can be proved; run myco server rollback --target cloudflare --version <id> (myco doctor shows the selected tool; its deployments list command names the versions).');
  const parsed = workerVersionId.safeParse(targetVersion);
  if (!parsed.success) throw new Error(`Cloudflare rollback refused because the target is not a valid Worker version ID. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
  const target = parsed.data;
  if (receipt === undefined && options.versionId === undefined) {
    let live;
    try { live = await cloudflareStatus({ ...bare, workerName: record.workerName, readRetry: options.readRetry }); }
    catch (cause) {
      throw new Error(`Cloudflare rollback refused because the current serving version could not be read. Run ${CLOUDFLARE_STATUS_COMMAND}.`, { cause });
    }
    if (!live.deployed || live.versionId === null) {
      throw new Error(`Cloudflare rollback refused because the current serving version could not be proved. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
    }
    if (live.versionId.toLowerCase() === target) throw new Error(`Cloudflare rollback refused because nothing new is serving since the update attempt. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
  }
  let evidence;
  try { evidence = await cloudflareVersionEvidence(bare, record, target); }
  catch (cause) {
    throw new Error(`Cloudflare rollback refused because schema evidence for Worker ${target} could not be read. D1 is at schema ${schema}. Run ${CLOUDFLARE_STATUS_COMMAND}.`, { cause });
  }
  const targetSchema = evidence?.schema ?? receipt?.start;
  if (targetSchema !== schema) {
    const found = targetSchema === undefined ? 'an unproved schema' : `schema ${targetSchema}`;
    throw new Error(`Cloudflare rollback refused because Worker ${target} has ${found} and D1 is at schema ${schema}. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
  }

  let bound = database;
  if (receipt !== undefined) {
    const stage = stageCloudflareClaimedMigrations(record, receipt, options.mycoHome);
    bound = { ...database, configDir: stage.dir, configFile: stage.configFile };
    const current = await readCloudflareMaintenance(bound);
    requireCloudflareUpdateDatabase(current, record, receipt);
    if (current.claim !== null && current.claim.owner !== receipt.owner) refuseCloudflareClaim(current, 'rollback', record);
    if (current.schema !== schema || (current.claim === null && pendingRollback?.owner !== receipt.owner)) {
      throw new Error(`The database changed before rollback could start. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
    }
  }
  if (schema === SERVER_SCHEMA_VERSION && await peopleUnplaced(bound)) throw new CloudflareMaintenanceRefused(PEOPLE_UNPLACED);
  if (schema >= REQUEST_SCHEMA || receipt?.binding !== undefined) {
    const binding = options.observed === undefined ? await authorizedIdentity(database, record) : options.observed;
    const from = await soleCloudflareVersion({ ...bare, workerName: record.workerName });
    if (!from || !record.databaseId || !state.deploymentId || !(evidence?.release ?? receipt?.predecessorRelease)) {
      throw new Error('Rollback needs the serving Worker, target release and database identity.');
    }
    if (receipt?.stage !== 'rollback-serving' || receipt.binding === undefined) {
      receipt = { ...receipt, operation: 'rollback', stage: 'rollback-serving', binding,
        rollbackFrom: from, predecessor: target, predecessorRelease: evidence?.release ?? receipt?.predecessorRelease, owner: receipt?.owner ?? randomUUID(),
        start: schema, target: receipt?.target ?? schema, release: receipt?.release ?? evidence!.release,
        databaseId: record.databaseId, deploymentId: state.deploymentId };
      record = saveCloudflareUpdate(record, receipt);
      writeDeploymentRecord(record, options.mycoHome);
    }
    if (from !== target && from !== receipt.rollbackFrom) throw new Error('The serving Worker changed before rollback.');
    const published = pendingRollback?.stage === 'rollback-serving' && from === target && binding?.servingVersion === target;
    if (!state.claim && !published) {
      await takeCloudflareClaim(bound, receipt, { ...options.claimRetry, report: options.report });
    }
  }
  const traffic = receipt && await soleCloudflareVersion({ ...bare, workerName: record.workerName });
  if (traffic !== target) {
    if (receipt?.rollbackFrom && traffic !== receipt.rollbackFrom) throw new Error('The serving Worker changed before rollback.');
    await rollbackWorker({ ...bare, workerName: record.workerName, versionId: target, message: options.message ?? 'myco server rollback' });
  }
  const after = await confirmCloudflareActivation(bound, {
    workerName: record.workerName, versionId: target, schema: targetSchema, next: receipt === undefined ? CLOUDFLARE_STATUS_COMMAND : CLOUDFLARE_ROLLBACK_COMMAND,
  });
  if (after.claim !== null && after.claim.owner !== receipt?.owner) refuseCloudflareClaim(after, 'rollback', record);
  let next: DeploymentRecord = {
    ...record, release: evidence?.release ?? receipt?.predecessorRelease,
    previousVersionId: null, versionId: target, deployedAt: new Date().toISOString(),
  };
  if (evidence !== null) next = recordCloudflareVersion(next, target, evidence);
  if (receipt !== undefined) {
    requireCloudflareUpdateDatabase(after, next, receipt);
    next = saveCloudflareUpdate(next, { ...receipt, stage: 'rollback-serving' });
    writeDeploymentRecord(next, options.mycoHome);
    if (receipt.binding !== undefined) {
      const worker = new CloudflareWorkerUpdate({ ...staged(next, options), workerRetry: options.workerRetry, report: options.report });
      await finishServing(bound, placementOperator(options), next, receipt, {
        versionId: target, schema, release: next.release!, next: CLOUDFLARE_ROLLBACK_COMMAND,
      }, () => worker.triggers(), after);
    } else if (after.claim !== null) await releaseCloudflareClaim(bound, receipt, { schema: receipt.start, next: CLOUDFLARE_ROLLBACK_COMMAND });
    next = saveCloudflareUpdate(next, { ...receipt, stage: 'abandoned' });
  }
  writeDeploymentRecord(next, options.mycoHome);
  return { versionId: target };
});

export interface CloudflareDeploymentStatus {
  record: DeploymentRecord;
  deployed: boolean;
  versionId: string | null;
  schema: number | null;
  workerSchema: number | null;
  /** Why the serving Worker's schema could not be read, or null when it was read or there was no live version to read. */
  workerSchemaError: string | null;
  workerError: string | null;
  workerPropagation: string | null;
  backupCredentialCheck: string | null;
  schemaError: string | null;
  maintenance: string;
}

export const cloudflareDeploymentStatus = lifecycleOperation('status', async (options: LifecycleOptions, record): Promise<CloudflareDeploymentStatus | null> => {
  if (record === null) return null;
  await preflight(options);
  const [worker, schema] = await Promise.allSettled([
    cloudflareStatus({ ...bareCommand(options), workerName: record.workerName, activeVersion: record.versionId, deployedAt: record.deployedAt, readRetry: options.readRetry }),
    readCloudflareMaintenance({ ...bareCommand(options), databaseName: record.databaseName }),
  ]);
  const backup = worker.status === 'fulfilled' && !worker.value.deployed ? null
    : backupCredentialNotice(await backupCredentialObservation({ ...bareCommand(options), workerName: record.workerName, readRetry: options.readRetry }), 'status');
  const detail = (error: unknown): string => error instanceof Error ? error.message : String(error);
  const pending = openCloudflareUpdate(record);
  const liveVersion = worker.status === 'fulfilled' ? worker.value.versionId : null;
  const owned = schema.status === 'fulfilled' && schema.value.claim !== null
    ? record.updateReceipts?.find(entry => entry.owner === schema.value.claim!.owner) : undefined;
  const [liveEvidence, traffic] = await Promise.all([
    liveVersion === null ? null : cloudflareVersionEvidence(bareCommand(options), record, liveVersion.toLowerCase()).catch((error: unknown) => ({ unread: detail(error) })),
    owned === undefined || schema.status !== 'fulfilled' || schema.value.schema !== owned.target ? undefined
      : cloudflareTraffic({ ...bareCommand(options), workerName: record.workerName }).catch(() => undefined),
  ]);
  const { updateReceipts: _receipts, ...visible } = record;
  return { record: visible, deployed: worker.status === 'fulfilled' && worker.value.deployed,
    versionId: liveVersion, workerSchema: liveEvidence === null || 'unread' in liveEvidence ? null : liveEvidence.schema,
    workerSchemaError: liveEvidence !== null && 'unread' in liveEvidence ? liveEvidence.unread : null,
    schema: schema.status === 'fulfilled' ? schema.value.schema : null,
    maintenance: schema.status === 'fulfilled' ? cloudflareMaintenanceLine(schema.value, record, {
      traffic, restore: owned === undefined ? undefined : cloudflareClaimRestore(bareCommand(options), record, owned),
    })
      : `Maintenance claim unknown because the database could not be read.${pending === undefined ? '' : ` Local update stage: ${pending.stage}.`} Run ${CLOUDFLARE_STATUS_COMMAND}.`,
    backupCredentialCheck: backup,
    workerPropagation: worker.status === 'fulfilled' ? worker.value.propagation ?? null : null,
    workerError: worker.status === 'rejected' ? detail(worker.reason) : null,
    schemaError: schema.status === 'rejected' ? detail(schema.reason) : null };
});

/**
 * Remove the Worker. The database, the bucket, the store, and the record all
 * stand: the Worker is re-creatable from the binary, the data is not, and
 * data removal stays a by-hand act this command refuses to own.
 */
export const destroyCloudflareDeployment = lifecycleOperation('destroy', async (options: LifecycleOptions, record): Promise<{ kept: string[] }> => {
  if (record === null) throw new Error(`${missingDeploymentRecordMessage(options.mycoHome)} Nothing to destroy.`);
  await preflight(options);
  const resources = cloudflareResources(record);
  await deleteWorker({ ...bareCommand(options), workerName: record.workerName });
  return { kept: [`d1 ${record.databaseName}`, `r2 ${record.bucketName}`, `r2 ${resources.recoveryBucketName}`, `vectorize ${resources.vectorIndexName}`, 'secrets store', 'the deployment record'] };
});
