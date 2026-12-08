import { z } from 'zod';
import { MAINTENANCE_CLAIM_KEY } from '@myco-server-worker/db/meta/write-fence.js';
import {
  CloudflareAuthenticationError,
  cloudflareDatabaseHasTables,
  D1_STATEMENT_TIMEOUT_MS,
  queryCloudflareDatabase,
  type CloudflareOptions,
} from './cloudflare.js';
import { CommandFailed } from './runner.js';
import { isD1Overload } from './cloudflare-migration-pacing.js';

export const CLOUDFLARE_STATUS_COMMAND = 'myco server status --target cloudflare';
const UPDATE_COMMAND = 'myco server update --target cloudflare';

const maintenanceRow = z.object({
  value: z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().safe()),
  claim: z.string().nullable(),
});
const claimValue = z.object({
  owner: z.string().min(1),
  operation: z.string().regex(/^[a-z]+(?:_[a-z]+)*$/),
  claimed_at: z.number().int().nonnegative().max(8_640_000_000_000_000),
});

export interface MaintenanceState {
  schema: number;
  claim: { operation: string; since: string } | null;
}

export class CloudflareMaintenanceHeld extends Error {}

/** Read the live stamp and claim in the same D1 snapshot. Claim tokens stay out of the operator result. */
export async function readCloudflareMaintenance(options: CloudflareOptions & { databaseName: string }): Promise<MaintenanceState> {
  let rows: unknown;
  try {
    rows = await queryCloudflareDatabase({
      ...options,
      sql: `SELECT value, (SELECT value FROM schema_meta WHERE key = '${MAINTENANCE_CLAIM_KEY}') AS claim
            FROM schema_meta WHERE key = 'version'`,
      timeoutMs: D1_STATEMENT_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof CommandFailed && /\bno such table:\s+(?:main\.)?schema_meta\b/i.test(error.stdout + error.stderr)
      && !await cloudflareDatabaseHasTables(options)) return { schema: 0, claim: null };
    throw error;
  }
  const answer = z.array(maintenanceRow).length(1).safeParse(rows);
  if (!answer.success) throw new Error('D1 did not return a valid schema stamp and maintenance state');
  const row = answer.data[0]!;
  if (row.claim === null) return { schema: row.value, claim: null };
  let value: unknown;
  try { value = JSON.parse(row.claim); }
  catch { throw new Error('D1 has an unreadable maintenance claim'); }
  const claim = claimValue.safeParse(value);
  if (!claim.success) throw new Error('D1 has an unreadable maintenance claim');
  return { schema: row.value, claim: {
    operation: claim.data.operation, since: new Date(claim.data.claimed_at).toISOString(),
  } };
}

export function cloudflareMaintenanceLine(claim: MaintenanceState['claim']): string {
  if (claim === null) return 'Maintenance claim is clear.';
  return `Maintenance claim held by another machine for ${claim.operation} since ${claim.since}. On the machine that started it, run ${UPDATE_COMMAND}.`;
}

export async function requireClearCloudflareMaintenance(
  options: CloudflareOptions & { databaseName: string }, action: 'create' | 'update' | 'rollback',
): Promise<MaintenanceState> {
  let state: MaintenanceState;
  try {
    state = action !== 'rollback' && !await cloudflareDatabaseHasTables(options)
      ? { schema: 0, claim: null } : await readCloudflareMaintenance(options);
  } catch (cause) {
    if (cause instanceof CloudflareAuthenticationError) throw cause;
    if (action === 'update' && isD1Overload(cause)) {
      throw new Error(`Schema update refused because D1 database ${options.databaseName} was overloaded (code 7429) before the update started; nothing was changed. Wait a few minutes for its load to settle, then run ${UPDATE_COMMAND}.`, { cause });
    }
    throw new Error(`Cloudflare ${action} refused because the database could not be read. Run ${CLOUDFLARE_STATUS_COMMAND}.`, { cause });
  }
  if (state.claim !== null) throw new CloudflareMaintenanceHeld(`Cloudflare ${action} refused. ${cloudflareMaintenanceLine(state.claim)}`);
  return state;
}
