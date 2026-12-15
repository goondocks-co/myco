import type { StorageAnswer, StorageSummary } from '@goondocks/myco-shared/storage-contract';

/** What a hosted server answers for its storage while its plan is not stated, measured at `now`. */
export const hostedStorage = (now: number): StorageAnswer => ({
  asOf: now, size: { state: 'known', value: 420_000_000 }, limitedBy: 'plan', plan: null, limit: { state: 'unknown', reason: 'plan_not_stated' },
  growth: { bytesPerDay: { state: 'known', value: 3_000_000 }, since: now - 10 * 86_400_000 }, reachesLimit: { state: 'unknown', reason: 'plan_not_stated' },
  dailyRows: {
    read: { limit: { state: 'unknown', reason: 'plan_not_stated' }, used: { state: 'unknown', reason: 'usage_not_readable' } },
    written: { limit: { state: 'unknown', reason: 'plan_not_stated' }, used: { state: 'unknown', reason: 'usage_not_readable' } },
  },
  space: { state: 'known', estimate: true, measuredAt: now - 3_600_000, sizeBytes: 420_000_000, countedBytes: 315_000_000, reliable: true, sampleRows: 500,
    kinds: [{ kind: 'capture', bytes: 210_000_000, share: 0.5, partial: false }, { kind: 'search', bytes: 105_000_000, share: 0.25, partial: true }],
    projects: [{ projectId: 'proj_storage', name: 'Project X', bytes: 252_000_000, share: 0.6 }], otherProjects: { count: 0, bytes: 0, share: 0 },
    withoutProject: { bytes: 63_000_000, share: 0.15 }, uncounted: { bytes: 105_000_000, share: 0.25 } },
});

/** What Needs you carries of a database well inside a stated limit. */
export const ROOMY_STORAGE: StorageSummary = {
  size: { state: 'known', value: 420_000_000 }, limitedBy: 'plan', limit: { state: 'known', value: 10_000_000_000 }, reachesLimit: { state: 'unknown', reason: 'years_away' },
};
