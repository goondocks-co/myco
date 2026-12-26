import * as z from 'zod/mini';
import { storageKind, storagePlan, storageUnknown } from './vocabulary.js';

const unknown = z.strictObject({ state: z.literal('unknown'), reason: z.enum(storageUnknown.values) });
/** A number this server holds, or why it does not: never a guess and never a zero standing in. */
const figure = z.union([z.strictObject({ state: z.literal('known'), value: z.number() }), unknown]);
const dailyRows = z.strictObject({ limit: figure, used: figure });

/** The database against its limit, measured in the read that answers it. */
const fullness = {
  /** The database's size now, in bytes. */
  size: figure,
  /** Where the limit comes from: the hosted plan, or the disk the database is on. */
  limitedBy: z.enum(['plan', 'disk']),
  /** A plan's limit; on a disk, what the database holds and the room free there now, which moves with everything else on it. */
  limit: figure,
  /** `reached` is the measured size at its limit. `estimated` is an instant still ahead, at the recorded growth from the size now. */
  reachesLimit: z.union([z.strictObject({ state: z.literal('reached') }), z.strictObject({ state: z.literal('estimated'), at: z.number() }), unknown]),
};
const summary = z.strictObject(fullness);

/** Estimated bytes, and their part of the database's size when sampled, from 0 to 1; null while the estimate is not reliable. */
const part = { bytes: z.number(), share: z.nullable(z.number()) };
/** Sampled from the tables, so every byte count here but `sizeBytes` is an estimate; the records themselves are never all read. */
const space = z.strictObject({
  state: z.literal('known'),
  estimate: z.literal(true),
  measuredAt: z.number(),
  /** The database's measured size at that instant. */
  sizeBytes: z.number(),
  /** What the sample adds up to. */
  countedBytes: z.number(),
  /** False when the sample adds up to more than the database held, so no share of it can be given. */
  reliable: z.boolean(),
  /** The most rows used from any one table. */
  sampleRows: z.number(),
  /** `partial` marks a kind with tables the sample leaves out, so its bytes are the least it holds. */
  kinds: z.array(z.strictObject({ kind: z.enum(storageKind.values), ...part, partial: z.boolean() })),
  /** The largest Projects sampled first; `name` is null for one no longer here. */
  projects: z.array(z.strictObject({ projectId: z.string(), name: z.nullable(z.string()), ...part })),
  /** The other Projects the sample found, which need not be every one. */
  otherProjects: z.strictObject({ count: z.number(), ...part }),
  /** Counted records that belong to no one Project. */
  withoutProject: z.strictObject(part),
  /** The rest of the database's size then: spare room in its pages, and records the sample leaves out. Null while not reliable. */
  uncounted: z.nullable(z.strictObject(part)),
  /** Present while a newer estimate has failed or been left unfinished; the server tries it again within minutes while it is awake. */
  newerUnfinished: z.optional(z.literal(true)),
});
const answer = z.strictObject({
  asOf: z.number(),
  ...fullness,
  /** Bytes inside the file that new records can use; only where the server can read it. */
  reusable: z.optional(figure),
  /** The plan the administrator stated, or the one the size alone settles; null while nothing says. */
  plan: z.nullable(z.enum(storagePlan.values)),
  /** Bytes a day over the recorded days, and the first of them. */
  growth: z.strictObject({ bytesPerDay: figure, since: z.nullable(z.number()) }),
  /** The plan's daily row limits; absent where no daily limit applies. */
  dailyRows: z.optional(z.strictObject({ read: dailyRows, written: dailyRows })),
  space: z.union([space, unknown]),
});

/** What the Storage page and `myco_cortex` `storage` are answered: one shape from one read. */
export const storageContract = { options: z.object({}), answer };
export type StorageAnswer = z.infer<typeof answer>;
export type StorageFigure = z.infer<typeof figure>;
/** The part of that read Needs you answers with, for Health to say. */
export type StorageSummary = z.infer<typeof summary>;
/** The database near its limit; `reachesAt` is null once its measured size is there. */
export interface StorageNotice { sizeBytes: number; limitBytes: number; reachesAt: number | null }
