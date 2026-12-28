
export interface Shard { index: number; count: number }

/** Stops a test that hangs. Files share a machine, so a limit near a test's own time would fail on a busy one. */
export const DEFAULT_TEST_TIMEOUT_MS: number = 120_000;
const MAX_SHARDS = 256;
/** Files that need the compiled binary: the build job runs them by name, and a whole run leaves them out. */
export const BUILD_JOB_FILES: string[] = ['tests/member/rbac-routing-smoke.test.ts'];

export function parseShard(value: string | undefined): Shard {
  if (value === undefined) return { index: 1, count: 1 };
  if (!/^[1-9]\d*\/[1-9]\d*$/.test(value)) throw new Error(`Invalid shard: ${value}; expected index/count`);
  const [index, count] = value.split('/').map(Number);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index > count || count > MAX_SHARDS) {
    throw new Error(`Invalid shard: ${value}; require 1 <= index <= count <= ${MAX_SHARDS}`);
  }
  return { index, count };
}

/** Assign whole items by estimated duration, retaining their original execution order. */
export function selectShard<T>(items: T[], shard: Shard, weight: (item: T) => number = () => 1) {
  const loads = Array<number>(shard.count).fill(0);
  const assignments = new Map<number, number>();
  items.map((item, index) => ({ index, weight: weight(item) }))
    .sort((a, b) => b.weight - a.weight || a.index - b.index)
    .forEach(({ index, weight: duration }) => {
      if (!Number.isFinite(duration) || duration <= 0) throw new Error('Shard weights must be positive and finite');
      const destination = loads.indexOf(Math.min(...loads));
      assignments.set(index, destination + 1);
      loads[destination] += duration;
    });
  const selected = items.filter((_, index) => assignments.get(index) === shard.index);
  if (selected.length === 0) throw new Error(`Shard ${shard.index}/${shard.count} contains no tests`);
  return selected;
}
