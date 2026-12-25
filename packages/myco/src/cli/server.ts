import { restoreServerRelease } from '../upgrade/server-release.js';
import { inspectLocalProgram } from '../server/local-program.js';
import { createHostedServer, localAttempt, operatorCommand, manualRollback, manualUpdate } from './server-operator.js';
import { openBrowser } from '@goondocks/myco-shared';
import { withoutServerTelemetry } from './operator-telemetry.js';
import { recoveryCredentialLines } from '../server/recovery-secret-report.js';
import { HOSTED_BACKUP_PAUSE_NOTICE, NATIVE_BACKUP_NOTICE } from '@goondocks/myco-shared/backup-words';
import { cloudflareWrappingKeyLine } from '../server/cloudflare-wrapping-key.js';
import { localBudgetStatus, cloudflareBudgetStatus, operatorBudgetLine } from '../server/budget-status.js';
import { rejoinHint } from '@goondocks/myco-shared/member-protocol';
import nodeFs from 'node:fs';
import { CommandFailed, type CommandRunner } from '../server/runner.js';
import { discardSignInPending, registerGitHubApp, RegistrationRefused, resolveSignInTarget, type RegisterOptions } from '../server/github-app.js';
import { ensureCommandDir, operationWranglerRunner, prepareWrangler, WranglerNotReady, missingDeploymentRecordMessage, cloudflareCredentialLines, deploymentRecordPath, peekDeploymentRecord, readDeploymentRecord, updateDeploymentRecord } from '../server/cloudflare.js';
import { DeployConfigIncomplete, renderDeployConfig } from '../server/deploy-config.js';
import { type LifecycleOptions, type CreatePlan, cloudflareDeploymentStatus, destroyCloudflareDeployment, planCloudflareDeployment } from '../server/cloudflare-lifecycle.js';
import { composeRetiredMessage, retiredComposeBundle } from '../server/targets.js';
import { parseFlags } from './flags.js';
import { BACKUP_CREDENTIAL_COMMAND, BackupCredentialCancelled, installBackupCredential } from '@myco/server/backup-credential.js';
import { installStorageReadKey, StorageKeyCancelled, storageReadKeyStatus } from '@myco/server/storage-read-key.js';
import { STORAGE_KEY_COMMAND } from '@myco/server/cloudflare-r2.js';
import path from 'node:path';
import { ownerLinkNext } from '@goondocks/myco-shared/setup-guidance';
import { resolveMycoHome } from '../paths/home.js';

import {
  DEFAULT_LOCAL_RECORD,
  LocalDeploymentAbsent,
  LocalRecordUnreadable,
  createLocalDeployment,
  localDeploymentId,
  localDeploymentPresent,
  readLocalRecord,
  removeLocalDeployment,
  resolveLocalPaths,
  type LocalDeploymentRecord,
} from '../server/local.js';
import { withLocalDiagnosticStore,withCloudflareDiagnosticStore,localUnplacedContextRecords, cloudflareUnplacedContextRecords, hookPlacementStatusLine } from '../server/hook-placement-status.js';
import { localServiceSpec, startLocalService, type LocalLifecycleDeps } from '../server/local-lifecycle.js';
import { keptArtifacts } from '../server/local-artifacts.js';
import { carriedNative, carriedNativeIfAny, runLocalDeployment } from '../server/local-run.js';
import { requireNativeDeps } from '../runtime/native-deps.js';
import { setupLocalOwner } from '../server/local-owner.js';
import { setupCloudflareOwner } from '../server/cloudflare-owner.js';
import { backupLocalDeployment, localRecoveryHold } from '../server/local-backup.js';
import { backupCloudflareDeployment, cloudflareRecoveryHoldOf } from '../server/cloudflare-backup.js';
import { materializeRecoveryStaging } from '../server/recovery-materialize.js';
import { abandonRecoveryHold, credentialsReport, recoveryHoldOfDestination, type RecoveryHoldOwner } from '../server/recovery-bundle.js';
import { restoreLocalDeployment } from '../server/local-recovery.js';
import { restoreCloudflareDeployment } from '../server/cloudflare-recovery.js';
import {
  ServicePathUnsupported,
  ServicePlatformUnsupported,
  servicePaths,
  statusOfService,
  uninstallService,
} from '../server/service.js';

export const SERVER_HELP = `Usage: myco server <command>

Commands (--target local runs the Deployment from this binary; --target cloudflare selects the Worker):
  setup-owner --target local             Create the first administrator on a stopped, fresh Deployment.
                                          Prints a private, expiring GitHub account-link URL.
                                          Retry replaces a pending link; existing members are preserved.
  setup-owner --target cloudflare         The same for the hosted Deployment this machine created, over
                                          its database with your Cloudflare login; it keeps serving.
                                          Needs its GitHub sign-in (\`myco server github-app\`) first.
  create --target local [--port <n>]      Provision a Deployment this machine runs itself: a data
                                          directory, generated secrets, and a migrated volume.
  run --target local                      Serve it in the foreground. This is what the service runs.
  install --target local                  Run it whenever you log in, restarting it if it stops.
  uninstall --target local                Stop it and remove the service. Its data is kept.

  create --target cloudflare --account-id <id> [--url <https://…>] [--dry-run] [--cpu-limit]
                                          --adopt-bucket puts a new database on an R2 bucket that
                                          already exists; without it, create refuses.
                                          Provision D1/R2/Vectorize/secrets store, install generated
                                          secrets, migrate, deploy, and write the deployment record.
                                          Needs supported Node and a Wrangler login on this machine and nothing
                                          else: the Worker, its dashboard and its migrations all
                                          travel in this binary. --url puts it on a domain you own.
                                          --dry-run lists what it would create, keep and bind, and
                                          changes nothing. Then: github-app, then setup-owner.
                                          --cpu-limit retries the configured CPU allowance now.
  status [--target local|cloudflare]       Report what is provisioned and running.
                                          With --target cloudflare: the record and the deployed version.
                                          Inspect one page of rebuild metadata.
                                          --account-id selects the hosted account.
  update --target local                   Update or recover the local server on its release channel.
  update --target cloudflare [--cpu-limit] Resume an interrupted update or install the requested release.
                                          With no request, check the server's release channel.
                                          Older servers first install support for update requests.
                                          A schema update waits for live runner leases and holds writes.
                                          --cpu-limit retries the CPU allowance even on the serving release.
  rollback --target cloudflare [--version <id>] [--message <text>]
                                          Return the Worker to an earlier version. Defaults to the
                                          version observed serving before the latest admitted update attempt.
                                          Requires --version when no earlier version is proved.
  materialize --from <staging> --to <dir>
                                          Materialize a myco-recovery/3 staging into a verified
                                          recovery artifact. Local only; reads the staging read-only.
  backup --to <dir> [--target local|cloudflare]
                                          Snapshot the database and blobs. Local/Cloudflare backups
                                          resume an incomplete directory and verify every blob.
                                          ${HOSTED_BACKUP_PAUSE_NOTICE}
                                          ${NATIVE_BACKUP_NOTICE}
                                          Credentials require separate secure recovery storage.
                                          Local/Cloudflare backups hold every object the snapshot
                                          names against deletion until the artifact completes, so
                                          storage grows by what deletion would have freed until then.
                                          Run the same command again to resume an interrupted copy.
                                          Hosted object copies can use this machine’s storage read key.
  recovery-hold --to <dir> [--target local|cloudflare]
                                          What the backup in <dir> holds on its source. --abandon
                                          gives that hold up, so deferred deletions are decided
                                          again; the incomplete directory can then only be replaced
                                          by a new capture. A hold never expires on its own.
  recovery-hold --token <id> --abandon [--target local|cloudflare]
                                          Give up a hold whose destination directory is gone. It
                                          releases only that operator hold, never an automatic
                                          export's.
  restore --target local --from <dir> [--secrets-from <file>] --yes [--port <n>]
                                          Recover into a fresh native Deployment directory. Verify
                                          data and independent credentials before publishing it.
                                          Keeps the source; refuses an existing destination.
  restore --target cloudflare --from <dir> [--secrets-from <file>] [--storage-key-from <file> | --slow-object-copy] --account-id <id> --yes
                                          Recover into fresh hosted resources under a fresh MYCO_HOME.
                                          Keeps the source and requires independent credentials.
                                          A storage key writes directly to the new bucket. The file
                                          holds the Access Key ID and Secret Access Key on two lines.
                                          Without one the restore stops before copying stored objects
                                          and states the estimate; --slow-object-copy accepts the
                                          rate-limited route (about 60 objects a minute).
                                          Verify sign-in and search readiness before cutover.
  restore --target local|cloudflare ... --new-credentials
                                          Generate a new wrapping key; enter stored credentials again.
                                          Omit SECRET_WRAP_KEY from --secrets-from.
  restore --target local|cloudflare ... --new-signin
                                          Replace sign-in; combine with --new-credentials to omit --secrets-from.
                                          Create a fresh session secret and configure GitHub sign-in
                                          afterward with server github-app. Keeps source sign-in intact.
  restore --target local|cloudflare ... --source-retired
                                          Confirm that the original serving instance is retired.
  restore --target local|cloudflare ... --fork
                                          Create a new tenant, preserving history and ending copied
                                          credentials, invitations, access keys and active runs.
                                          Replacement retains the tenant and requires --source-retired.
  destroy --target local [--data] [--yes] Remove the service; --data also removes its data.
  destroy --target cloudflare --yes       Remove the Worker; its database, bucket and secrets store stay.
  config [--out <path>] [--fleet <n>]     Render the Cloudflare deploy config from the committed
                                          configuration and this machine's deployment record.
                                          --fleet sets how many runtimes the server may start at
                                          once; the next update deploys it.
  backup-credential --target cloudflare   Add or rotate the backup access key using a hidden prompt or
                                          piped stdin. Checks access before saving it on the server.
  storage-key --target cloudflare         Add or rotate this machine’s storage read key for manual backups.
                                          Use hidden prompts or pipe the two key values on separate lines.
  github-app --existing --client-id <id> --client-secret-stdin --url <url> [--target local|cloudflare]
                                          Install or rotate sign-in credentials with an existing App.
                                          Repository-key setup follows separately; sign-in needs no App key.
  github-app --url <https://…> [--org <name>] [--app-name <text>] [--target local|cloudflare]
                                          --name is an alias for --app-name.
                                          Native setup requires a stopped server. Stop a foreground run
                                          with Ctrl-C, or use server uninstall to stop its service.
                                          Start it again after setup to use the new sign-in credentials.
                                          Register a new App for sign-in and read-only repository access,
                                          or extend the configured sign-in App without replacing it.
                                          --private-key-file <pem> or --private-key-stdin imports a generated
                                          App key after verifying its identity and required read permissions.
                                          Lost key: generate a new key in GitHub and run the import again.
  github-app --discard-pending [--target local|cloudflare]
                                          Print the saved app URL, then discard its unfinished registration.
                                          Delete or reuse that app on GitHub before registering another.

A Deployment run from this binary needs no container runtime and no Node.
Cloudflare setup checks Node and offers a private, pinned Wrangler install.
Run myco setup --create cloudflare. Neither tool is needed on
the Deployment.`;

/** The verbs a Deployment this machine runs answers to; every other verb belongs to the hosted targets. */
const LOCAL_VERBS = new Set(['create', 'run', 'install', 'uninstall', 'status', 'update', 'destroy']);

/**
 * Whether the Deployment answers on its own address.
 *
 * A unit the platform reports as loaded says the service was accepted, not that
 * the process inside it is serving; a crash loop reports loaded on every
 * platform. The address is what a member reaches, so the address is what is
 * asked.
 */
async function reachable(record: { port: number; origin?: string }): Promise<boolean> {
  const base = record.origin ?? `http://127.0.0.1:${record.port}`;
  try {
    const answered = await fetch(new URL('/health', base), { signal: AbortSignal.timeout(2_000) });
    return answered.ok;
  } catch {
    return false;
  }
}

/**
 * What an operator backup is holding on this Deployment, when one is. Deletions are recorded and deferred while it is
 * open, so storage grows by what they would have freed; only the backup completing, or being given up, releases it.
 */
async function reportOperatorHold(owner: RecoveryHoldOwner): Promise<void> {
  let held: Awaited<ReturnType<RecoveryHoldOwner['open']>>;
  try {
    held = await owner.open();
  } catch (error) {
    // Silence here would read as "no backup holds this Deployment", which is the one thing this must never say.
    console.log(`  Backup hold: unreadable — ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (held === null) return;
  console.log(`  Backup hold: ${held.token} since ${new Date(held.acquiredAt).toISOString()}`);
  console.log('               deletions are deferred while an operator backup holds this Deployment\'s objects');
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** What `create --target cloudflare --dry-run` prints: each step with what it would do, the bindings, and the address. */
export function createPlanLines(plan: CreatePlan): string[] {
  const width = Math.max(...plan.steps.map((s) => s.action.length));
  return [
    `\nCloudflare Deployment plan for account ${plan.accountId}. Nothing was created or changed.`,
    ...plan.steps.map((s) => `  ${s.action.padEnd(width)}  ${s.kind} ${s.displayName ?? s.name}`),
    `  Bindings:  ${plan.bindings.join(', ')}`,
    `  URL:       ${plan.url}`,
    '\nRun the same command without --dry-run to carry it out.',
  ];
}

/** The two commands after a hosted create, in order: its GitHub sign-in, then its first administrator. */
export function hostedNextSteps(url: string | undefined): string[] {
  return [
    '\nNext:',
    `  1. myco server github-app --target cloudflare --url ${url ?? '<the Deployment\'s https address>'}`,
    '  2. myco server setup-owner --target cloudflare',
  ];
}

interface ServerCliDeps {
  readRetry?: LifecycleOptions['readRetry'];
  runner?: CommandRunner;
  fetchImpl?: typeof fetch;
  openUrl?: RegisterOptions['openUrl'];
  readSecret?: () => Promise<string>;
  storageKeyInput?: Parameters<typeof installStorageReadKey>[0]['input'];
  cloudflareOwner?: typeof setupCloudflareOwner;
  localOwner?: typeof setupLocalOwner;
  local?: LocalLifecycleDeps;
}

export function run(args: string[], deps: ServerCliDeps = {}): Promise<void> {
  return args[0] === 'run' ? runCommand(args, deps) : withoutServerTelemetry(() => runCommand(args, deps));
}

async function runCommand(args: string[], deps: ServerCliDeps): Promise<void> {
  const [command, ...rest] = args;
  if (command === '__operator') return operatorCommand(rest);
  if (command === undefined || command === '--help' || command === '-h') {
    console.log(SERVER_HELP);
    process.exit(command === undefined ? 2 : 0);
  }

  const { flags, positionals } = parseFlags(rest);
  const credentialLines = cloudflareCredentialLines();
  const emittedCredentials = new Set<string>();
  const report = (line: string): void => {
    if (credentialLines.includes(line)) {
      if (emittedCredentials.has(line)) return;
      emittedCredentials.add(line);
    }
    console.log(line);
  };

  /** Which target a lifecycle verb acts on: named, else the one this machine holds. */
  const target = (): 'cloudflare' | 'local' => {
    const named = flags.get('target');
    if (named === 'compose') fail(composeRetiredMessage(retiredComposeBundle()));
    if (named === 'cloudflare' || named === 'local') return named;
    if (named !== undefined) fail(`--target must be local or cloudflare, and is ${JSON.stringify(named)}`);
    const held: string[] = [];
    if (readDeploymentRecord() !== null) held.push('cloudflare');
    const bundle = retiredComposeBundle();
    if (bundle !== null) fail(composeRetiredMessage(bundle));
    if (localDeploymentPresent()) held.push('local');
    // Two Deployments on one machine is a choice the operator makes per verb,
    // never one this guesses from what happens to be on disk.
    if (held.length > 1) fail(`this machine holds more than one Deployment (${held.join(', ')}); pass --target ${held.join(' or --target ')}`);
    return (held[0] as 'cloudflare' | 'local' | undefined) ?? 'local';
  };

  /** The Cloudflare lifecycle inputs a verb needs; only a deploying verb needs a checkout. */
  let operatorRunner: CommandRunner | undefined;
  const cloudflareOptions = () => {
    // A flag this target refuses by name is answered first: a refusal about a
    // missing value tells an operator to supply one, which is the wrong move
    // when the flag beside it does not apply here at all.
    if (flags.has('dir')) fail('--dir is not a flag for this target: the Worker, its dashboard and its migrations all travel in this binary, so a deploy reads no checkout.');
    if (flags.has('no-drain')) fail('--no-drain is not a flag for this target. A Worker-only update waits for nothing. A schema update waits for live runner leases.');
    // A plan reads the record where it lies; every other verb reads it through the layout move.
    const record = flags.has('dry-run') ? peekDeploymentRecord() : readDeploymentRecord();
    const accountId = flags.get('account-id') ?? record?.accountId;
    if (accountId === undefined || accountId === '' || accountId === 'true') fail('pass --account-id <id> (`myco setup --create cloudflare` lists accounts and guides selection).');
    for (const line of credentialLines) report(line);
    return { accountId, readRetry: deps.readRetry, fetchImpl: deps.fetchImpl, runner: operatorRunner ??= operationWranglerRunner(deps.runner), report,
      ...((command === 'create' || command === 'update') && flags.has('cpu-limit') ? { cpuLimit: true } : {}) };
  };

  /** Where this machine's own Deployment lives, and what it is running under. */
  const localSpec = () => localServiceSpec(resolveMycoHome(), deps.local ?? {});


  try {
    if (flags.get('target') === 'compose') fail(composeRetiredMessage(retiredComposeBundle()));
    if (command === 'rotate' || command === 'adopt') fail(`myco server ${command} is retired. Use myco server create --target local.`);
    if (command === 'setup-owner') {
      const selected = target();
      const result = selected === 'cloudflare'
        ? await (deps.cloudflareOwner ?? setupCloudflareOwner)(cloudflareOptions())
        : await (deps.localOwner ?? setupLocalOwner)(resolveLocalPaths(), carriedNative());
      console.log(`First administrator: ${result.memberId}`);
      console.log('Private owner link (expires in 15 minutes):');
      console.log(result.url);
      console.log(`Expires: ${new Date(result.expiresAt).toISOString()}. Keep this link private.`);
      console.log(ownerLinkNext(result.url, selected));
      return;
    }
    if (LOCAL_VERBS.has(command) && target() === 'local') {
      requireNativeDeps();
      const paths = resolveLocalPaths();

      if (command === 'create') {
        const portFlag = flags.get('port');
        const existing = localDeploymentPresent(paths) ? readLocalRecord(paths) : DEFAULT_LOCAL_RECORD;
        const port = portFlag === undefined ? existing.port : Number(portFlag);
        if (portFlag !== undefined && (portFlag === 'true' || !Number.isInteger(port))) fail('--port needs a whole number.');
        const record: LocalDeploymentRecord = { ...existing, port };
        const { generated, applied } = createLocalDeployment(record, carriedNative(), paths);
        console.log('\nDeployment ready.');
        console.log(`  Directory:  ${paths.root}`);
        console.log(`  Address:    http://127.0.0.1:${record.port}`);
        console.log(`  Schema:     ${applied === 0 ? 'already current' : `${applied} step${applied === 1 ? '' : 's'} applied`}`);
        if (generated.length > 0) console.log(`  Secrets:    generated ${generated.join(', ')}`);
        console.log('\n`myco server install` runs it whenever you log in.');
        return;
      }

      if (command === 'run') {
        const started = await runLocalDeployment(paths);
        console.log(`Deployment serving on http://127.0.0.1:${started.port}`);
        console.log(`Agent work requires an explicitly opted-in machine: on this machine or another, run \`myco runner register http://127.0.0.1:${started.port}\` (use this Deployment's reachable address remotely), then \`myco runner install\`.`);
        // The process stays up until the platform signals it; `startDeployment`
        // owns the drain.
        await new Promise<never>(() => {});
        return;
      }

      if (command === 'install') {
        const spec = localSpec();
        const record = readLocalRecord(paths);
        const outcome = await startLocalService(spec, `http://127.0.0.1:${record.port}`, { ...deps.local, restoreProgram: release => restoreServerRelease(resolveMycoHome(), release), log: console.log }, 'install');
        console.log('Deployment installed and running.');
        console.log(`  Unit:       ${outcome.unitFile}`);
        console.log(`  Logs:       ${servicePaths(spec, deps.local?.service?.platform).outLog}`);
        return;
      }

      if (command === 'uninstall') {
        const outcome = uninstallService(localSpec(), deps.local?.service);
        console.log(outcome.removed ? 'Deployment service removed. Its data is kept.' : 'No service unit was installed.');
        return;
      }



      if (command === 'status') {
        if (!localDeploymentPresent(paths)) { console.log('No Deployment on this machine. `myco server create --target local` provisions one.'); return; }
        const record = readLocalRecord(paths);
        localAttempt(resolveMycoHome(), 'local');
        const service = statusOfService(localSpec(), deps.local?.service);
        console.log('\nDeployment');
        console.log(`  Directory:  ${paths.root}`);
        console.log(`  Address:    ${record.origin ?? `http://127.0.0.1:${record.port}`}`);
        console.log(`  Service:    ${service.loaded ? 'running at login' : service.detail ?? 'not installed'}`);
        const pin = inspectLocalProgram(resolveMycoHome());
        console.log('  Program:    ' + (pin === 'damaged' ? 'damaged program.json. Run myco server update --target local.' : pin ? pin.release + ' (own copy)' : 'follows this machine’s binary. Run myco server update --target local.'));
        console.log(await hookPlacementStatusLine(() => localUnplacedContextRecords(paths, carriedNative())));
        console.log(await operatorBudgetLine(()=>localBudgetStatus(paths,carriedNative())));
        await reportOperatorHold(localRecoveryHold(paths, carriedNative()));
        console.log(`  Serving:    ${(await reachable(record)) ? 'answering on its address' : 'not answering — see ~/.myco/logs/server.log'}`);
        return;
      }

      if (command === 'update') {
        if (flags.has('source-commit')) fail('--source-commit requires --target cloudflare.');
        await manualUpdate({ local: { ...deps.local, native: carriedNative(), log: console.log }, report: console.log });
        return;
      }

      if (command === 'destroy') {
        const removeData = flags.has('data');
        if (removeData && !flags.has('yes')) {
          fail('--data removes the Deployment directory and everything in it. Re-run with --yes to confirm.');
        }
        const removed = uninstallService(localSpec(), deps.local?.service);
        // Read while the volume is still there: what names these artifacts is the Deployment they were taken from.
        const kept = removeData
          ? keptArtifacts(paths, localDeploymentId(paths, carriedNative()))
          : null;
        if (removeData) removeLocalDeployment(paths);
        // The service is what this stops. A Deployment someone started in a
        // terminal with `server run` is that terminal's to end, and saying it
        // stopped would be false.
        console.log(removeData
          ? 'Deployment and its data removed.'
          : removed.removed
            ? 'Deployment service removed. Its data is kept.'
            : 'No service was installed. Its data is kept.');
        if (kept !== null) {
          console.log(`Its recovery artifacts are kept, and are what is left to restore from: ${kept.root} (${kept.complete} complete).`);
          console.log('Restore one with `myco server restore --target local --from <artifact> --secrets-from <secrets>`, or remove that directory to let them go.');
        }
        return;
      }

      fail(`\`myco server ${command}\` is not a verb for a Deployment this machine runs. Try create, run, install, uninstall, status, update or destroy.`);
    }

    if (command === 'create' && target() === 'cloudflare') {
      const urlFlag = flags.get('url');
      if (urlFlag === '' || urlFlag === 'true') fail('--url needs the address members reach this Deployment at, e.g. --url https://myco.example.com');
      if (flags.has('dry-run')) {
        const plan = await planCloudflareDeployment({ ...cloudflareOptions(), ...(urlFlag === undefined ? {} : { url: urlFlag }) });
        for (const line of createPlanLines(plan)) console.log(line);
        return;
      }
      const created = await createHostedServer({ ...cloudflareOptions(), ...(urlFlag === undefined ? {} : { url: urlFlag }), ...(flags.has('adopt-bucket') ? { adoptBucket: true } : {}) });
      console.log('\nCloudflare Deployment deployed.');
      if (created.createdResources.length > 0) console.log(`  Provisioned: ${created.createdResources.join(', ')}`);
      console.log(`  Version:     ${created.versionId ?? 'unknown'}`);
      // The path this home actually holds it at: a `MYCO_HOME` somewhere else
      // makes a literal a file the operator will not find.
      console.log(`  Record:      ${deploymentRecordPath()}`);
      if (created.record.url !== undefined) console.log(`  URL:         ${created.record.url}`);
      for (const line of hostedNextSteps(created.record.url)) console.log(line);
      return;
    }



    if (command === 'status' && target() === 'cloudflare') {
      localAttempt(resolveMycoHome());
      const record = readDeploymentRecord();
      if (record === null) { console.log(`${missingDeploymentRecordMessage()} myco server create --target cloudflare --account-id <id> provisions one.`); return; }
      const options = cloudflareOptions();
      console.log('\nCloudflare Deployment');
      console.log(`  ${storageReadKeyStatus(record)}`);
      const status = (await cloudflareDeploymentStatus(options))!;
      console.log(`  Worker:     ${status.record.workerName} (account ${status.record.accountId})`);
      console.log(`  Worker (live): ${status.workerPropagation ?? (status.workerError === null ? status.deployed ? status.versionId ?? 'version unavailable' : 'not deployed' : `unavailable — ${status.workerError}`)}`);
      console.log(`  ${cloudflareWrappingKeyLine()}`);
      if (status.backupCredentialCheck !== null) console.log(status.backupCredentialCheck);
      console.log(`  Worker (recorded): ${status.record.versionId ?? 'never'} at ${status.record.deployedAt}`);
      console.log(`  Release (recorded at last deploy): ${status.record.release ?? 'unknown (not recorded)'}`);
      console.log(`  Schema (live): ${status.schema ?? `unavailable — ${status.schemaError}`}`);
      if (status.deployed) console.log(`  Schema (serving Worker): ${status.workerSchema ?? (status.workerSchemaError === null ? 'unknown (version evidence unavailable)' : `unavailable — ${status.workerSchemaError}`)}`);
      console.log(`  URL (recorded): ${status.record.url ?? 'unknown'}`);
      console.log(`  ${status.maintenance}`);
      if (status.workerError === null && status.deployed && status.versionId !== null && status.versionId !== status.record.versionId) {
        console.log(`The live Worker is version ${status.versionId}, not the one recorded; run myco server status --target cloudflare after the deploy settles. The recorded release does not identify the live Worker.`);
      }
      const lastSchema = status.record.schemaUpdates?.at(-1);
      if (lastSchema !== undefined) {
        const recorded = `bookmark ${lastSchema.bookmark} recorded at ${lastSchema.recordedAt}`;
        console.log(`  Last schema update (${lastSchema.appliedAt !== undefined ? 'applied' : status.schema === lastSchema.schemaAfter ? 'completed; confirmed by live schema' : 'recovery point recorded; migration not confirmed'}): ${lastSchema.schemaBefore} → ${lastSchema.schemaAfter}, ${recorded}${lastSchema.appliedAt === undefined ? '' : `, applied at ${lastSchema.appliedAt}`}`);
      }
      console.log(await hookPlacementStatusLine(() => cloudflareUnplacedContextRecords({ ...cloudflareOptions(), fetch: deps.fetchImpl })));
      console.log(await operatorBudgetLine(()=>cloudflareBudgetStatus({...cloudflareOptions(),fetch:deps.fetchImpl})));
      await reportOperatorHold(cloudflareRecoveryHoldOf(cloudflareOptions()));
      return;
    }

    if (command === 'rollback' && target() === 'cloudflare') {
      const versionFlag = flags.get('version');
      const messageFlag = flags.get('message');
      if (versionFlag === '' || versionFlag === 'true') fail('pass --version <id> (`myco doctor` shows the selected tool; its deployments list command names versions), or omit the flag to use the record\'s last recorded version.');
      const rolled = await manualRollback({
        ...cloudflareOptions(),
        versionId: versionFlag,
        message: messageFlag !== undefined && messageFlag !== '' && messageFlag !== 'true' ? messageFlag : undefined,
      });
      console.log(`Cloudflare Deployment rolled back to version ${rolled.versionId}.`);
      return;
    }

    if (command === 'rollback') {
      fail('rollback is a --target cloudflare verb.');
    }

    if (command === 'update' && target() === 'cloudflare') {
      await manualUpdate(cloudflareOptions(), flags.get('source-commit'));
      return;
    }

    if (command === 'destroy' && target() === 'cloudflare') {
      if (flags.has('data')) fail('--data does not apply to the Worker target: the database, bucket, and secrets store are never removed by this command.');
      if (!flags.has('yes')) fail('destroy removes the Worker. The database, bucket, and secrets store are kept. Re-run with --yes to confirm.');
      const destroyed = await destroyCloudflareDeployment(cloudflareOptions());
      console.log(`Worker removed. Kept: ${destroyed.kept.join(', ')}.`);
      return;
    }

    if (command === 'materialize') {
      const from = flags.get('from');
      const to = flags.get('to');
      if (from === undefined || from === '' || from === 'true') fail('materialize needs --from <staging dir>.');
      if (to === undefined || to === '' || to === 'true') fail('materialize needs --to <dir>.');
      const done = await materializeRecoveryStaging({ staging: from!, destination: to!, report: (line) => { console.log(line); } });
      console.log(`Verified data artifact written to ${path.resolve(to!)} (${done.snapshot!.blobCount} blobs)`);
      console.log(credentialsReport(done.snapshot!.credentialsRequired));
      return;
    }

    if (command === 'backup') {
      const to = flags.get('to');
      if (to === undefined || to === '' || to === 'true') fail('backup needs --to <dir>.');
      const selected = target();
      const report = (line: string) => { console.log(line); };
      const done = selected === 'local'
        ? await backupLocalDeployment({ destination: to!, report, native: carriedNative() })
        : await backupCloudflareDeployment({ ...cloudflareOptions(), destination: to!, report });
      console.log(`Verified data artifact written to ${path.resolve(to!)} (${done.snapshot!.blobCount} blobs)`);
      console.log(credentialsReport(done.snapshot!.credentialsRequired));
      return;
    }

    if (command === 'recovery-hold') {
      const selected = target();
      if (selected !== 'local' && selected !== 'cloudflare') fail('recovery-hold needs --target local or --target cloudflare.');
      const to = flags.get('to');
      const token = flags.get('token');
      const abandon = flags.has('abandon');
      if ((to === undefined || to === '' || to === 'true') && (token === undefined || token === '' || token === 'true')) {
        fail('recovery-hold needs --to <dir>, or --token <id> --abandon for a lost directory.');
      }
      const localPaths = resolveLocalPaths();
      if (selected === 'local' && !localDeploymentPresent(localPaths)) fail('No Deployment on this machine holds a recovery hold.');
      const owner = selected === 'local' ? localRecoveryHold(localPaths, carriedNative()) : cloudflareRecoveryHoldOf(cloudflareOptions());
      if (token !== undefined && token !== '' && token !== 'true') {
        if (!abandon) fail('recovery-hold --token reads nothing on its own; add --abandon to give that hold up.');
        const answer = await owner.release(token, 'abandoned');
        if (answer.state === 'other-holder') fail('that hold belongs to this Deployment\'s own export, not an operator backup.');
        console.log(`Recovery hold ${token} is ${answer.state}. Deferred deletions are decided again at the next pass.`);
        return;
      }
      if (to === undefined || to === '' || to === 'true') fail('recovery-hold needs --to <dir>, or --token <id> --abandon for a lost directory.');
      if (!abandon) {
        const held = await recoveryHoldOfDestination(to!, owner);
        console.log(`Recovery hold ${held.token} recorded by ${path.resolve(to!)} is ${held.state}.`);
        if (held.state === 'open') console.log('Every object its snapshot names is held: deletions are recorded and deferred until this backup completes or is given up.');
        if (held.state === 'open' && !held.sourceMatchesBinding) {
          console.log(held.bound
            ? 'The source no longer answers the Deployment this backup was bound to: it can only be replaced by a new capture.'
            : 'This hold is not yet bound to a source identity, so no snapshot may be captured under it.');
        }
        return;
      }
      const given = await abandonRecoveryHold(to!, owner, (line) => { console.log(line); });
      console.log(`Recovery hold ${given.token} is ${given.state}. Deferred deletions are decided again at the next pass.`);
      console.log('This destination can no longer be resumed; capture into a new directory.');
      return;
    }

    if (command === 'restore') {
      const selected = target();
      if (flags.has('source-retired') && selected !== 'cloudflare' && selected !== 'local') fail('--source-retired requires --target cloudflare or --target local.');
      if (flags.has('fork') && selected !== 'cloudflare' && selected !== 'local') fail('--fork requires --target cloudflare or --target local.');
      if (flags.has('new-signin') && selected !== 'cloudflare' && selected !== 'local') fail('--new-signin requires --target cloudflare or --target local.');
      const from = flags.get('from');
      if (from === undefined || from === '' || from === 'true') fail('restore needs --from <dir>.');
      const secretsFile = flags.get('secrets-from');
      if (secretsFile === '' || secretsFile === 'true') fail('--secrets-from needs a credentials file.');
      const storageKeyFile = flags.get('storage-key-from');
      if (storageKeyFile !== undefined && selected !== 'cloudflare') fail('--storage-key-from requires --target cloudflare.');
      if (storageKeyFile === '' || storageKeyFile === 'true') fail('--storage-key-from needs a storage key file.');
      if (flags.has('slow-object-copy') && selected !== 'cloudflare') fail('--slow-object-copy requires --target cloudflare.');
      if (secretsFile === undefined && !flags.has('new-credentials')) fail(`${selected === 'local' ? 'native' : 'hosted'} recovery needs --secrets-from <file> with independently held recovery credentials, or --new-credentials to enter stored credentials again.`);
      if (selected === 'cloudflare') {
        if (!flags.has('yes')) fail('hosted recovery provisions a new Deployment; re-run with --yes to confirm.');
        const options = cloudflareOptions();
        // A restore often starts on a machine that never ran a server: what it lacks is put in place here, never by creating a server.
        await prepareWrangler({ runner: options.runner, cwd: ensureCommandDir(resolveMycoHome()), mycoHome: resolveMycoHome(), report }, async (_question, step) => step === 'install' || process.stdin.isTTY, 'Run the restore again.');
        const restored = await restoreCloudflareDeployment({ ...options, source: from!, secretsFile, storageKeyFile, acceptSlowObjectCopy: flags.has('slow-object-copy'), fetch: deps.fetchImpl,
          newCredentials: flags.has('new-credentials'), newSignIn: flags.has('new-signin'), tenantMode: flags.has('fork') ? 'fork' : 'replacement', sourceRetired: flags.has('source-retired'), native: carriedNativeIfAny() });
        console.log(`${flags.has('fork') ? 'Fork' : 'Replacement'} deployed at ${restored.record.url}, schema ${restored.schemaVersion}, Worker ${restored.record.versionId}.`);
        console.log(flags.has('fork') ? `A new tenant was created. Copied credentials, invitations and agent access keys are inactive. To use it from a machine, ${rejoinHint(restored.record.url)}.` : 'The Deployment identity and carried live authority were retained. This is the same tenant.');
        console.log('Source data was preserved. Sign-in, attached workers and embedding readiness still require verification before cutover.');
        console.log(`Automatic backups need a backup access key validated for the restored database. Reuse the kept account-wide key in the same account, or create a key for a different account. Run \`${BACKUP_CREDENTIAL_COMMAND}\` using the same MYCO_HOME.`);
        if (flags.has('new-signin')) console.log(`Using the same MYCO_HOME (${resolveMycoHome()}), configure destination sign-in with: myco server github-app --target cloudflare --url ${restored.record.url} --name "Myco Recovery"`);
        if (restored.credentialsToReenter !== undefined) for (const line of recoveryCredentialLines(restored.credentialsToReenter)) console.log(line);
        return;
      }
      if (selected === 'local') {
        if (!flags.has('yes')) fail('native recovery publishes a new Deployment from the artifact; re-run with --yes to confirm.');
        const port = flags.get('port');
        const restored = await restoreLocalDeployment({ source: from!, secretsFile, newCredentials: flags.has('new-credentials'), native: carriedNative(),
          newSignIn: flags.has('new-signin'),
          tenantMode: flags.has('fork') ? 'fork' : 'replacement', sourceRetired: flags.has('source-retired'),
          ...(port === undefined ? {} : { port: Number(port) }), report: (line) => console.log(line) });
        console.log(`Native recovery volume ready at schema ${restored.schemaVersion}. Source data was preserved.`);
        console.log(flags.has('fork') ? `A new tenant was created. Copied credentials, invitations and agent access keys are inactive. To use it from a machine, ${rejoinHint()}.` : 'The Deployment identity and carried live authority were retained. This is the same tenant.');
        console.log(`Keep MYCO_HOME set to ${resolveMycoHome()} for this recovered Deployment.`);
        console.log(`Start it with this binary (${process.execPath}) and arguments: server run --target local`);
        if (restored.credentialsToReenter !== undefined) for (const line of recoveryCredentialLines(restored.credentialsToReenter)) console.log(line);
        return;
      }
    }

    if (command === 'config') {
      let record = readDeploymentRecord();
      if (record === null) fail(missingDeploymentRecordMessage());
      const fleetFlag = flags.get('fleet');
      if (fleetFlag !== undefined) {
        const fleet = Number(fleetFlag);
        if (fleetFlag === 'true' || !Number.isInteger(fleet) || fleet < 1) fail('--fleet needs a whole number of runtimes, 1 or more.');
        record = updateDeploymentRecord({ fleet });
        console.log(`Fleet set to ${fleet} runtime${fleet === 1 ? '' : 's'}; the next \`server update\` deploys it.`);
      }
      const rendered = renderDeployConfig(record, deploymentRecordPath());
      const out = flags.get('out');
      if (out === undefined || out === '' || out === 'true') {
        process.stdout.write(rendered);
      } else {
        nodeFs.writeFileSync(out, rendered, { mode: 0o600 });
        console.log(`Deploy config written to ${out}`);
      }
      return;
    }

    if (command === 'storage-key') {
      if (positionals.length > 0 || [...flags.keys()].some(key => key !== 'target') || rest.length > 2) {
        fail(`Run \`${STORAGE_KEY_COMMAND}\` with the hidden prompts or pipe the two key values on separate lines.`);
      }
      if (flags.get('target') !== 'cloudflare') fail(`Run \`${STORAGE_KEY_COMMAND}\`.`);
      await installStorageReadKey({ fetch: deps.fetchImpl, input: deps.storageKeyInput, report });
      return;
    }

    if (command === 'backup-credential') {
      if (positionals.length > 0 || [...flags.keys()].some((key) => key !== 'target')) fail('backup-credential accepts only --target cloudflare. Use the hidden prompt or pipe the key on stdin; never pass it as an argument.');
      if (flags.get('target') !== 'cloudflare') fail('backup-credential needs --target cloudflare.');
      await installBackupCredential({ runner: deps.runner, fetchImpl: deps.fetchImpl, readSecret: deps.readSecret });
      console.log('Backup access key saved. Automatic backups can run now.');
      console.log(HOSTED_BACKUP_PAUSE_NOTICE);
      console.log('“Back up every” in Settings controls the schedule.');
      return;
    }

    if (command === 'github-app') {
      if (flags.has('discard-pending')) {
        if (['existing', 'client-id', 'client-secret', 'client-secret-stdin', 'private-key-file', 'private-key-stdin', 'org', 'name', 'app-name'].some((key) => flags.has(key))) fail('--discard-pending cannot be combined with app registration or credentials. Run myco server github-app --discard-pending --target <target> on its own.');
        await discardSignInPending(resolveSignInTarget(flags.get('target')), (line) => console.log(line));
        return;
      }
      const url = flags.get('url');
      if (url === undefined || url === 'true' || url === '') fail('github-app needs --url <https://…>, the address members open the dashboard at.');
      const existing = flags.has('existing');
      const clientId = flags.get('client-id');
      if (existing && (!clientId || clientId === 'true' || !flags.has('client-secret-stdin'))) fail('--existing needs --client-id <id> --client-secret-stdin; regenerate the app secret on GitHub, then pipe it to this command.');
      if (!existing && (clientId !== undefined || flags.has('client-secret-stdin'))) fail('--client-id and --client-secret-stdin require --existing.');
      if (flags.has('client-secret')) fail('pipe the regenerated secret to --client-secret-stdin; do not pass --client-secret.');
      if (existing && flags.has('org')) fail('--org applies to registering a new app; omit it with --existing.');
      if (flags.has('private-key')) fail('App key was not saved: use --private-key-file <downloaded.pem> or --private-key-stdin; never pass key bytes in argv.');
      if (flags.has('private-key-file') && flags.has('private-key-stdin')) fail('App key was not saved: choose --private-key-file <downloaded.pem> or --private-key-stdin.');
      if (flags.has('private-key-stdin') && flags.has('client-secret-stdin')) fail('App key was not saved: stdin cannot hold two credentials. Use --private-key-file <downloaded.pem> with --client-secret-stdin.');
      const keyFile = flags.get('private-key-file');
      if (keyFile === 'true' || keyFile === '') fail('App key was not saved: --private-key-file needs a path. Next: myco server github-app --url <url> --private-key-file <downloaded.pem>.');
      const target = resolveSignInTarget(flags.get('target'));
      if (target.kind === 'local') requireNativeDeps();
      const readPrivateKey = keyFile === undefined ? (flags.has('private-key-stdin') ? () => (deps.readSecret ?? readSignInSecret)() : undefined) : async () => {
        const pem = nodeFs.readFileSync(keyFile, 'utf8');
        console.log(`Downloaded private key remains at ${keyFile}; remove it after confirming dashboard status.`);
        return pem;
      };
      const clientSecret = existing ? await (deps.readSecret ?? readSignInSecret)() : undefined;
      if (target.kind === 'cloudflare') for (const line of credentialLines) report(line);
      const result = await registerGitHubApp({
        url: url!,
        org: flags.get('org'),
        name: flags.get('app-name') ?? flags.get('name'),
        readPrivateKey,
        existing: existing ? { clientId: clientId!, clientSecret: clientSecret! } : undefined,
        target,
        runner: deps.runner,
        fetchImpl: deps.fetchImpl,
        openUrl: deps.openUrl ?? openBrowser,
        log: (line) => console.log(line),
      });
      console.log(`\nGitHub App:  ${result.app.name} (${result.app.htmlUrl})`);
      console.log(`Client ID:   ${result.app.clientId}`);
      console.log(`Owner:       ${result.app.ownerLogin ?? (existing ? 'not checked' : 'not identified')}`);
      console.log(`Callback:    ${result.callbackUrl}${existing ? ' must be listed in the app' : ''}`);
      if (result.signInInstalled || result.repositoryAccess !== 'instructions') console.log(`Installed:   ${target.kind === 'cloudflare' ? `Worker ${target.record.workerName}` : target.paths.root}`);
      if (result.verified.ok) console.log(`Sign-in:     ${new URL(url!).origin} sends sign-in to GitHub with client ${result.app.clientId}; sign in once to confirm.`);
      else if (result.verified.pendingStart) console.log(`Next:        ${result.verified.reason}`);
      else if (result.verified.notChecked) console.log(result.verified.reason);
      else fail(`Installed, but sign-in did not verify: ${result.verified.reason}`);
      return;
    }

    console.error(`Unknown command: ${command}\n`);
    console.log(SERVER_HELP);
    process.exit(2);
  } catch (err) {
    if (err instanceof BackupCredentialCancelled || err instanceof StorageKeyCancelled) { console.log(err.message); process.exit(130); }
    if (err instanceof RegistrationRefused || err instanceof WranglerNotReady) fail(err.message);
    if (err instanceof DeployConfigIncomplete) fail(err.message);
    if (err instanceof LocalDeploymentAbsent || err instanceof LocalRecordUnreadable) fail(err.message);
    if (err instanceof ServicePathUnsupported || err instanceof ServicePlatformUnsupported) fail(err.message);
    if (err instanceof CommandFailed) fail(err.message);
    fail(err instanceof Error ? err.message : String(err));
  }
}

/** Read one piped secret without terminal echo or command-line exposure. */
async function readSignInSecret(): Promise<string> {
  if (process.stdin.isTTY) throw new RegistrationRefused('pipe the credential to --client-secret-stdin or the PEM to --private-key-stdin; use --private-key-file <downloaded.pem> for a downloaded key.');
  let value = '';
  for await (const chunk of process.stdin) value += String(chunk);
  return value.replace(/\r?\n$/, '');
}
