/**
 * Where the Worker's database binding becomes a store: the only place that reads it. Every request, wake, clock and
 * recovery producer takes the Deployment's database from here, so each of their writes meets the write fence.
 */
import type { RelationalStore } from '../../core/adapters.js';
import { fenceWrites } from '../../db/meta/write-fence.js';

/** One fenced store per binding: what is keyed by the store (settings snapshots, reported waits) stays keyed across requests and wakes, as it was by the binding. */
const fenced = new WeakMap<RelationalStore, RelationalStore>();

export function deploymentStore(bindings: { MYCO_DB: RelationalStore }): RelationalStore {
  const raw = bindings.MYCO_DB;
  // A configuration without the binding reports the capability absent rather than failing at boot.
  if (raw === undefined) return raw;
  let store = fenced.get(raw);
  if (store === undefined) fenced.set(raw, store = fenceWrites(raw));
  return store;
}
