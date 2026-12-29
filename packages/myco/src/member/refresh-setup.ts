/** Finish a member home's update using the installed binary under a bounded subprocess budget. */
import { spawnSync } from '@goondocks/myco-shared/child-process';

export const MEMBER_REFRESH_TIMEOUT_MS = 120_000;
/** The member op that only asks again about refused renewals, for a home whose agent setup a peer manages. */
export const RENEWAL_REPAIR_VERB = 'repair-renewals';

/** Set for a run whose output `myco update` shows a person at a terminal: the run itself writes to a pipe. */
export const PERSON_READS_ENV = 'MYCO_PERSON_READS';

function runInstalled(binary: string, home: string, args: readonly string[], timeoutMs: number, person = false): void {
  const ran = spawnSync(binary, ['member', ...args], {
    cwd: home, env: { ...process.env, MYCO_HOME: home, [PERSON_READS_ENV]: person ? '1' : undefined }, encoding: 'utf8', timeout: Math.min(MEMBER_REFRESH_TIMEOUT_MS, timeoutMs),
  });
  for (const line of (ran.stdout ?? '').split('\n').filter(line => line.trim() !== '')) console.log(`  ${line}`);
  if (ran.error || ran.status !== 0) throw new Error(ran.error?.message ?? (ran.stderr?.trim().split('\n')[0] || (ran.stdout?.trim() ? 'the lines above say why' : `it ended with ${ran.status ?? ran.signal}`)));
}

export async function refreshMemberSetup(binary: string, home: string, timeoutMs = MEMBER_REFRESH_TIMEOUT_MS, person = false): Promise<void> {
  runInstalled(binary, home, ['provision', '--refresh'], timeoutMs, person);
}

export async function repairMemberRenewals(binary: string, home: string, person = false): Promise<void> {
  runInstalled(binary, home, [RENEWAL_REPAIR_VERB], MEMBER_REFRESH_TIMEOUT_MS, person);
}
