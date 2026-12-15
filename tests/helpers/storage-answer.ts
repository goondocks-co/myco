import type { StorageAnswer } from '@goondocks/myco-shared/storage-contract';

/** What a hosted server answers for its storage while its plan is not stated, measured at `now`. */
export const hostedStorage = (now: number): StorageAnswer => ({
  asOf: now, size: { state: 'known', value: 420_000_000 }, limitedBy: 'plan', plan: null, limit: { state: 'unknown', reason: 'plan_not_stated' },
  growth: { bytesPerDay: { state: 'known', value: 3_000_000 }, since: now - 10 * 86_400_000 }, limitReachedAt: { state: 'unknown', reason: 'plan_not_stated' },
  dailyRows: {
    read: { limit: { state: 'unknown', reason: 'plan_not_stated' }, used: { state: 'unknown', reason: 'usage_not_readable' } },
    written: { limit: { state: 'unknown', reason: 'plan_not_stated' }, used: { state: 'unknown', reason: 'usage_not_readable' } },
  },
  space: { state: 'known', estimate: true, measuredAt: now - 3_600_000, sampleRows: 500, kinds: [{ kind: 'capture', bytes: 210_000_000 }, { kind: 'search', bytes: 105_000_000 }],
    projects: [{ projectId: 'proj_storage', name: 'Project X', bytes: 252_000_000 }], otherProjects: { count: 0, bytes: 0 }, withoutProject: 63_000_000, uncounted: 105_000_000 },
});
