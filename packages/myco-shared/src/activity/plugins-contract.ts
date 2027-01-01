import * as z from 'zod/mini';

const answer = z.object({
  revision: z.number(),
  plugins: z.array(z.object({ manifest: z.looseObject({ id: z.string(), name: z.string() }), addedAt: z.number(), addedBy: z.optional(z.nullable(z.string())), removedAt: z.nullable(z.number()) })),
});
export const pluginsContract = { options: z.object({}), answer };
