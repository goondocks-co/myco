/**
 * The deploy configuration, derived — never hand-edited.
 *
 * `wrangler.deploy.toml` combines the committed binding declarations with the
 * account, routes, resource names and resource ids in the deployment record.
 */
import type { DeploymentRecord } from './cloudflare.js';
import { WRANGLER_TEMPLATE } from './wrangler-template.js';
import { VECTOR_BINDINGS } from './vector-config.js';
import { cloudflareResources, recoveryConfigurationOf } from './cloudflare-resources.js';
import { getPluginVersion } from '../version.js';

/**
 * Configuration tables the free plan serves unconditionally.
 *
 * The paid CPU limit is admitted separately and omitted after account refusal.
 */
export const FREE_TIER_SURFACES = [
  '[observability]',
  '[observability.logs]',
  '[[d1_databases]]',
  '[[r2_buckets]]',
  '[[ratelimits]]',
  '[assets]',
  '[triggers]',
  '[[durable_objects.bindings]]',
  '[[migrations]]',
  '[[secrets_store_secrets]]',
  '[ai]',
  '[[vectorize]]',
  '[vars]',
] as const;

/** Paid-plan tables the renderer conditionally includes. */
export const PAID_PLAN_SURFACES = ['[limits]'] as const;

/** Whether this release has provider evidence that its CPU limit is refused. */
export function cpuLimitRefusedForThisRelease(record: DeploymentRecord): boolean {
  return record.cpuLimitRefusedRelease === getPluginVersion();
}

const DATABASE_ID_PLACEHOLDER = '<YOUR_D1_DATABASE_ID>';
const SOURCE_ENTRY_LINE = 'main = "src/index.ts"';
const RESOURCE_FIELDS = [
  ['name', 'workerName'], ['database_name', 'databaseName'],
  ['bucket_name', 'bucketName'], ['bucket_name', 'recoveryBucketName'], ['index_name', 'vectorIndexName'],
] as const;

/**
 * What a staged deploy runs and how wrangler must treat it: the carried bundle
 * is already built, and the staging directory beside it holds the dashboard and
 * the migrations. `no_bundle` turns `find_additional_modules` on by default,
 * which sweeps every file under the entry's directory into the Worker script,
 * so the entry sits alone in its own directory AND the sweep is turned off.
 */
const STAGED_ENTRY_LINES = [
  'main = "worker/worker.js"',
  'no_bundle = true',
  'find_additional_modules = false',
].join('\n');

/** Raised when the record cannot feed the renderer; names every missing fact. */
export class DeployConfigIncomplete extends Error {
  constructor(readonly missing: readonly string[], recordPath: string) {
    super(
      `the deployment record is missing ${missing.join(', ')}. `
      + `Add the field(s) to ${recordPath} (databaseId: the D1 UUID from `
      + 'the selected tool’s d1 list; storeId: from its secrets-store store list --remote). Run `myco doctor` to find that tool.',
    );
    this.name = 'DeployConfigIncomplete';
  }
}

/** The routes block for a record whose URL is a custom domain; a workers.dev URL needs none. */
function routesLine(url: string | undefined, recordPath: string): string | null {
  if (url === undefined) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`the deployment record's url is not a URL: ${JSON.stringify(url)} (${recordPath})`);
  }
  if (parsed.port !== '') {
    throw new Error(`the deployment record's url carries a port (${parsed.host}); a Cloudflare custom domain has none (${recordPath})`);
  }
  if (parsed.hostname.endsWith('.workers.dev')) return null;
  return `routes = [ { pattern = "${parsed.hostname}", custom_domain = true } ]`;
}

/** The deploy config for this record: the committed base with the record's account, routes, database id, and secrets store. */
export function renderDeployConfig(record: DeploymentRecord, recordPath: string): string {
  const resources = cloudflareResources(record);
  const missing: string[] = [];
  if (record.databaseId === undefined || record.databaseId === '') missing.push('databaseId');
  if (missing.length > 0) throw new DeployConfigIncomplete(missing, recordPath);

  const header = [`account_id = "${record.accountId}"`];
  const routes = routesLine(record.url, recordPath);
  if (routes !== null) header.push(routes);

  if (!WRANGLER_TEMPLATE.includes(SOURCE_ENTRY_LINE)) {
    throw new Error('the template carries no source entry line to replace; renderDeployConfig and wrangler.toml have drifted');
  }
  const defaults = cloudflareResources();
  let body = WRANGLER_TEMPLATE
    .replace(SOURCE_ENTRY_LINE, STAGED_ENTRY_LINES)
    .replace(DATABASE_ID_PLACEHOLDER, record.databaseId!) + VECTOR_BINDINGS;
  if (cpuLimitRefusedForThisRelease(record)) {
    body = body.replace(/^\[limits\][\s\S]*?(?=^\[|(?![\s\S]))/m, '');
  }
  for (const [key, field] of RESOURCE_FIELDS) {
    const declaration = new RegExp(`^${key} = "${defaults[field]}"$`, 'gm');
    if ([...body.matchAll(declaration)].length !== 1) throw new Error(`the template must declare exactly one default ${key} for ${field}`);
    body = body.replace(declaration, `${key} = "${resources[field]}"`);
  }
  if (record.storeId !== undefined && record.storeId !== '') {
    body += [
      '',
      '[[secrets_store_secrets]]',
      'binding = "SECRET_WRAP_KEY"',
      `store_id = "${record.storeId}"`,
      `secret_name = "${resources.wrapKeySecretName}"`,
      '',
    ].join('\n');
  }
  if (record.fleet !== undefined && (!Number.isInteger(record.fleet) || record.fleet < 1)) {
    throw new Error(`the deployment record's fleet is not a whole number of runtimes: ${JSON.stringify(record.fleet)} (${recordPath})`);
  }
  // What the Worker is told about itself: the origin the clock's runs call back to, the fleet the dispatcher counts
  // against, and the one database a recovery export may name. Each is the record's, never a request's.
  const vars: string[] = [];
  if (record.url !== undefined) vars.push(`MYCO_ORIGIN = "${new URL(record.url).origin}"`);
  if (record.fleet !== undefined) vars.push(`MYCO_FLEET = "${record.fleet}"`);
  vars.push(`MYCO_RECOVERY_ACCOUNT_ID = "${record.accountId}"`, `MYCO_RECOVERY_DATABASE_ID = "${record.databaseId!}"`);
  // The configuration the Deployment's own recovery producer records, as JSON in one TOML basic string.
  vars.push(`MYCO_RECOVERY_CONFIGURATION = ${JSON.stringify(JSON.stringify(recoveryConfigurationOf(record)))}`);
  if (vars.length > 0) body += ['', '[vars]', ...vars, ''].join('\n');
  return `${header.join('\n')}\n${body}`;
}

/**
 * The committed configuration shaped for a local parity/dev boot:
 * `global_fetch_strictly_public` dropped (a scenario's loopback provider stub
 * must be reachable), the `[assets]` table dropped (a fresh worktree holds no
 * ui/dist, and every parity route is worker-owned). A multi-line flags array or
 * a second flag fails loudly rather than shipping a silently different runtime.
 */
const PARITY_DROPPED_HEADERS = ['[assets]'];

/**
 * Whether a table is dropped for parity: the assets, and nothing else. The
 * class-lifecycle ledger rides into parity whole, so a local boot applies the
 * same migrations a deploy does and refuses the same ones.
 */
function parityDrops(header: string): boolean {
  return PARITY_DROPPED_HEADERS.includes(header);
}

export function parityWranglerConfig(): string {
  const kept: string[] = [];
  let header: string | null = null;
  let block: string[] = [];
  const flush = (): void => {
    if (header === null || !parityDrops(header)) kept.push(...block);
    block = [];
  };
  for (const line of WRANGLER_TEMPLATE.split('\n')) {
    if (line.startsWith('compatibility_flags')) {
      if (!line.includes(']')) throw new Error('compatibility_flags spans lines; teach parityWranglerConfig before reformatting wrangler.toml');
      const stripped = line.replace(/"global_fetch_strictly_public"\s*,?\s*/, '');
      if (/"/.test(stripped.split('=')[1] ?? '')) block.push(stripped);
      continue;
    }
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) { flush(); header = trimmed; }
    block.push(line);
  }
  flush();
  return kept.join('\n');
}
