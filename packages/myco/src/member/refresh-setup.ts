/** Finish a member home's update using the installed binary under a bounded subprocess budget. */
import { spawnSync } from '@goondocks/myco-shared/child-process';

export const MEMBER_REFRESH_TIMEOUT_MS = 120_000;
/** The member op that only asks again about refused renewals, for a home whose agent setup a peer manages. */
export const RENEWAL_REPAIR_VERB = 'repair-renewals';

function runInstalled(binary: string, home: string, args: readonly string[], timeoutMs: number): void {
  const ran = spawnSync(binary, ['member', ...args], {
    cwd: home, env: { ...process.env, MYCO_HOME: home }, encoding: 'utf8', timeout: Math.min(MEMBER_REFRESH_TIMEOUT_MS, timeoutMs),
  });
  for (const line of (ran.stdout ?? '').split('\n').filter(line => line.trim() !== '')) console.log(`  ${line}`);
  if (ran.error || ran.status !== 0) throw new Error(ran.error?.message ?? ran.stderr?.trim().split('\n')[0] ?? `refresh exited ${ran.status}`);
}

export async function refreshMemberSetup(binary: string, home: string, timeoutMs = MEMBER_REFRESH_TIMEOUT_MS): Promise<void> {
  runInstalled(binary, home, ['provision', '--refresh'], timeoutMs);
}

export async function repairMemberRenewals(binary: string, home: string): Promise<void> {
  runInstalled(binary, home, [RENEWAL_REPAIR_VERB], MEMBER_REFRESH_TIMEOUT_MS);
}
