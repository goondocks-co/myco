/**
 * A wake reads the write fence before its tick, and does nothing while it holds: no model call, object upload or vector
 * write starts against a Deployment whose writes would be refused. The hosted clock's recovery continuation runs first,
 * as it must while the database exports and cannot be read. It uses a fenced reservation for export starts and
 * reads the fence before stages that upload.
 */
import type { RelationalStore } from './adapters.js';
import { readWriteFence, type WriteFence } from '../db/meta/write-fence.js';
import { emit } from '../telemetry.js';

/** How soon a fenced wake looks again: an update or other maintenance holds the fence for minutes, not seconds. */
export const FENCED_WAKE_MS = 60_000;

/**
 * Whether this wake may run, recording one line when it may not. A fence that cannot be read is no answer: the
 * database is unreadable while its own export runs, and the recovery continuation must still advance it. The wake runs
 * as it would without this read, and any write it makes still meets the fence at commit.
 */
export async function wakeAdmitted(store: () => RelationalStore, wake: 'clock' | 'cron'): Promise<boolean> {
  const fence = await readable(store);
  if (fence === null || !fence.fenced) return true;
  emit({ kind: 'wake_fenced', wake, fence: fence.reason, found: fence.found });
  return false;
}

/** Whether the fence holds, as `wakeAdmitted` reads it, for work inside a wake that the wake itself records. */
export async function wakeFenced(store: () => RelationalStore): Promise<boolean> {
  return (await readable(store))?.fenced === true;
}

async function readable(store: () => RelationalStore): Promise<WriteFence | null> {
  try { return await readWriteFence(store()); }
  catch { return null; }
}
