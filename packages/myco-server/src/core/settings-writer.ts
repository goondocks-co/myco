import { failureTelemetry, emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import { within } from './recovery-inventory.js';
import { INTERVAL_SETTING, stopDisabledRecovery } from './recovery-schedule.js';
import { settingsWriter } from './settings.js';

/** What a saved setting needs: the store, the target it is judged against, and the work some leaves set going. */
export type WriterEnv = Pick<ServerEnv, 'db' | 'platform' | 'wake' | 'recovery'>;

/** The time a saved backup setting waits for each follow-up operation before the schedule reconciles it. */
const RECOVERY_REARM_MS = 5_000;

/** A saved setting keeps its success response when the work that follows it fails. */
async function followUp(env: WriterEnv, kind: 'recovery_stop_deferred' | 'recovery_wake_deferred' | 'idle_close_wake_deferred' | 'publication_wake_deferred', work: () => Promise<void>): Promise<void> {
  try { await within(work, RECOVERY_REARM_MS, Date.now); }
  catch (error) { emit({ kind, ...failureTelemetry(error, env.platform.classifyError) }); }
}

export async function rearmPublication(env: WriterEnv): Promise<void> {
  if (env.wake !== undefined) await followUp(env, 'publication_wake_deferred', env.wake);
}

async function rearmRecovery(env: WriterEnv): Promise<void> {
  await followUp(env, 'recovery_stop_deferred', () => stopDisabledRecovery(env, Date.now()));
  const wake = env.wake;
  if (wake !== undefined) await followUp(env, 'recovery_wake_deferred', wake);
}

/** A saved idle close wakes the catch-up, so the rebuild of session deadlines starts now rather than at the next tick. */
async function wakeForRebuild(env: WriterEnv): Promise<void> {
  const wake = env.wake;
  if (wake !== undefined) await followUp(env, 'idle_close_wake_deferred', wake);
}

export const IDLE_CLOSE_LEAF = 'agent.titling_idle_close_minutes';

/** The writer for this request, judging writes against this Deployment's target. The caller's admin role is asserted inside every commit by the guarded store it passes. */
export function writerFor(env: WriterEnv) {
  return settingsWriter(env.db, { target: env.platform.name, rearm: async ({ leaf }) => {
    if (leaf === INTERVAL_SETTING) await rearmRecovery(env);
    else if (leaf === IDLE_CLOSE_LEAF) await wakeForRebuild(env);
  } });
}
