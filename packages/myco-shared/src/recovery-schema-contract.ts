import * as z from 'zod/mini';

/** The schema objects of a Deployment's database, as a provider answers them, a staging records them or a snapshot holds them. */
export const recoverySchemaObjects = z.array(z.object({
  type: z.enum(['table', 'index', 'view', 'trigger']),
  name: z.string().check(z.minLength(1)),
  sql: z.string().check(z.minLength(1)),
  storage: z.nullable(z.enum(['table', 'virtual', 'view'])),
}));
export type RecoverySchemaObject = z.infer<typeof recoverySchemaObjects>[number];
