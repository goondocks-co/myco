import * as z from 'zod/mini';
import { sporeEraseKept, type SporeEraseRefusal } from './vocabulary.js';

const options = z.object({ id: z.string(), expect_revision: z.int().check(z.nonnegative()) });
const answer = z.strictObject({
  spore: z.string(),
  /** Its place in history: an erased spore is never current. */
  status: z.string(),
  revision: z.number(),
  erased_at: z.number(),
  /** The member who erased it. */
  erased_by: z.nullable(z.string()),
  /** True when it was erased before this call, which then changed nothing. */
  already: z.boolean(),
  /** What this did not reach, how to remove it there, the spores and session the server can name, and whether more spores came from it than are named. No ids means none are named, not that none exist. */
  not_erased: z.array(z.strictObject({ what: z.enum(sporeEraseKept.values), ids: z.array(z.string()), more: z.boolean(), next: z.string() })),
});

const statuses: Record<SporeEraseRefusal, number> = { spore_not_found: 404, spore_changed: 409, not_admin: 403, id_required: 400, revision_required: 400 };

/** What erasing a spore takes and answers, on the dashboard's route and `myco_spores` `erase` alike. */
export const sporeEraseContract = { options, answer, statuses };
export type SporeEraseAnswer = z.infer<typeof answer>;
