import * as z from 'zod/mini';

const line = z.nullable(z.string());
const signal = z.looseObject({
  kind: z.string(), tone: z.string(), affects: line, standing: z.string(), step: z.optional(z.string()),
});
const answer = z.looseObject({
  items: z.array(signal), unavailable: z.array(z.looseObject({ kind: z.string(), affects: line })),
  storage: z.nullable(z.looseObject({})), readAgainAt: z.optional(z.number()),
});

/** The agent tools' `signals`: what `GET /api/signals` answers, each signal with the facts of its own kind. Loose, so a reader of an earlier release still reads a later server. */
export const signalsContract = { options: z.object({}), answer };
