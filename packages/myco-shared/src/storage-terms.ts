import type { StorageKind, StoragePlan, StorageUnknown } from './vocabulary.js';

/** `dailyRows` are the rows a day the plan allows, counted from midnight UTC; null where it sets no daily limit. */
interface PlanLimits { label: string; databaseBytes: number; dailyRows: { read: number; written: number } | null }
/** What each hosted plan allows one database: https://developers.cloudflare.com/d1/platform/limits/ and /pricing/. */
export const STORAGE_PLAN_LIMITS: Readonly<Record<StoragePlan, PlanLimits>> = {
  free: { label: 'Workers Free', databaseBytes: 500_000_000, dailyRows: { read: 5_000_000, written: 100_000 } },
  paid: { label: 'Workers Paid', databaseBytes: 10_000_000_000, dailyRows: null },
};

/** Why a plan nobody stated is known. */
export const STORAGE_PLAN_FROM_SIZE_WORDS = `The database is larger than ${STORAGE_PLAN_LIMITS.free.label} allows, so it is on the paid plan.`;

/** How far ahead of the date the limit would be reached an administrator is told. */
export const STORAGE_NOTICE_DAYS = 30;
/** Days of sizes growth is read over, and the least that gives a rate. */
export const STORAGE_GROWTH_DAYS = 30;
export const STORAGE_GROWTH_MIN_DAYS = 7;
/** Projects the space is told for by name; the rest are one sum. */
export const STORAGE_PROJECTS_NAMED = 20;

export const STORAGE_KIND_LABELS: Readonly<Record<StorageKind, string>> = {
  capture: 'Captured events',
  conversations: 'Conversations',
  files: 'Records of stored files',
  knowledge: 'Spores, plans and code maps',
  search: 'Search',
  work: 'Myco’s own work',
  other: 'Other',
};

/** When an estimate that did not finish is tried again. */
export const STORAGE_ESTIMATE_RETRY_WORDS = 'The server tries it again within minutes while it is awake.';

export const STORAGE_UNKNOWN_WORDS: Readonly<Record<StorageUnknown, string>> = {
  not_recorded_yet: 'This is worked out once a day, and the first has not finished yet.',
  sample_unfinished: `The last estimate did not finish. ${STORAGE_ESTIMATE_RETRY_WORDS}`,
  size_not_reported: 'The database did not report its size. Refresh to ask it again.',
  plan_not_stated: 'Cloudflare does not tell this server which plan it is on. Choose the plan to set the limit.',
  disk_not_readable: 'This server could not read how much room its disk has. Check the disk it is on, then refresh.',
  history_too_short: `Growth needs ${STORAGE_GROWTH_MIN_DAYS} days of recorded sizes.`,
  not_growing: 'The database is not growing.',
  years_away: 'At this rate it is more than ten years away.',
  usage_not_readable: 'Cloudflare reports rows used only in your account’s own dashboard, which this server does not read.',
};
