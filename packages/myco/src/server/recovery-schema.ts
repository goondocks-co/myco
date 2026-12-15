/** Parses a recovery schema read back from a provider or a staging. The server's catalogue owns what it means. */
import { z } from 'zod';

const schemaObject = z.object({
  type: z.enum(['table', 'index', 'view', 'trigger']), name: z.string().min(1), sql: z.string().min(1),
  storage: z.enum(['table', 'virtual', 'view']).nullable(),
});
export const schemaObjects = z.array(schemaObject);
