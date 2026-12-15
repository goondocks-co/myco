import * as z from 'zod/mini';
import { storageKind, storagePlan, storageUnknown } from './vocabulary.js';

/** A number this server holds, or why it does not: never a guess and never a zero standing in. */
const figure = z.union([
  z.strictObject({ state: z.literal('known'), value: z.number() }),
  z.strictObject({ state: z.literal('unknown'), reason: z.enum(storageUnknown.values) }),
]);
const dailyRows = z.strictObject({ limit: figure, used: figure });
/** Sampled from the tables, so every byte count here is an estimate; the records themselves are never all read. */
const space = z.strictObject({
  state: z.literal('known'),
  estimate: z.literal(true),
  measuredAt: z.number(),
  /** The most rows read from any one table. */
  sampleRows: z.number(),
  kinds: z.array(z.strictObject({ kind: z.enum(storageKind.values), bytes: z.number() })),
  /** The largest Projects first; `name` is null for one no longer here. */
  projects: z.array(z.strictObject({ projectId: z.string(), name: z.nullable(z.string()), bytes: z.number() })),
  otherProjects: z.strictObject({ count: z.number(), bytes: z.number() }),
  /** Counted records that belong to no one Project. */
  withoutProject: z.number(),
  /** The rest of the database's size then: spare room in its pages, and records the sample does not cover. */
  uncounted: z.number(),
});
const answer = z.strictObject({
  asOf: z.number(),
  /** The database's size now, in bytes. */
  size: figure,
  /** Bytes inside the file that new records can use; only where the server can read it. */
  reusable: z.optional(figure),
  /** Where the limit comes from: the plan the administrator stated, or the disk the database is on. */
  limitedBy: z.enum(['plan', 'disk']),
  plan: z.nullable(z.enum(storagePlan.values)),
  limit: figure,
  /** Bytes a day over the recorded days, and the first of them. */
  growth: z.strictObject({ bytesPerDay: figure, since: z.nullable(z.number()) }),
  /** When the database reaches its limit at that rate, in epoch milliseconds. */
  limitReachedAt: figure,
  /** The plan's daily row limits; absent where no daily limit applies. */
  dailyRows: z.optional(z.strictObject({ read: dailyRows, written: dailyRows })),
  space: z.union([space, z.strictObject({ state: z.literal('unknown'), reason: z.enum(storageUnknown.values) })]),
});

/** What the Storage page, Health and `myco_cortex` `storage` are answered: one shape from one read. */
export const storageContract = { options: z.object({}), answer };
export type StorageAnswer = z.infer<typeof answer>;
export type StorageFigure = z.infer<typeof figure>;
