
export interface Shard { index: number; count: number }

export const DEFAULT_TEST_TIMEOUT_MS: number = 30_000;
const MAX_SHARDS = 256;
export const PARITY_PLAN_PREFIX: string = '[myco-parity-plan] ';
/** Fill execution groups in input order within duration and worker limits. */
export function groupByDuration<T>(items: T[], budgetMs: number, weight: (item: T) => number, maxItems = Infinity) {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw new Error('Group budget must be positive and finite');
  if (maxItems !== Infinity && (!Number.isSafeInteger(maxItems) || maxItems <= 0)) throw new Error('Group item limit must be a positive integer');
  const groups = [];
  let group = [];
  let elapsed = 0;
  for (const item of items) {
    const duration = weight(item);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('Group weights must be positive and finite');
    if (group.length > 0 && (group.length >= maxItems || elapsed + duration > budgetMs)) {
      groups.push(group);
      group = [];
      elapsed = 0;
    }
    group.push(item);
    elapsed += duration;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

/** Select one intact group from an already assigned shard. */
export function selectGroup<T extends { label: string }>(groups: T[], label: string | undefined) {
  if (label === undefined) return groups;
  const selected = groups.filter((group) => group.label === label);
  if (selected.length === 0) throw new Error(`Group ${label} is not in the selected shard`);
  return selected;
}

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
