/** A job as a claim answers it, defined once: the exact shape a server sends, and the tolerant one a runner reads. */
import * as z from 'zod/mini';
import { LOGIN_KINDS, type JobLogin } from './agents-list.js';
import type { Decoded } from './contract.js';
import { REASONING_TIERS } from './execution-profile.js';
import { parseRepositoryCheckoutSpec } from './repository.js';
import { MYCO_TOKENS } from './secret-shapes.js';

/** What a claim names: a login, none, or one this runner can't read. */
export type NamedLogin = JobLogin | 'unreadable' | undefined;

const text = z.string().check(z.minLength(1));
const loginOf = (object: typeof z.object | typeof z.strictObject) => object({ id: text, kind: z.enum(LOGIN_KINDS) });
const readLogin = loginOf(z.object);

export function namedLoginOf(value: unknown): NamedLogin {
  if (value === undefined || value === null) return undefined;
  const read = readLogin.safeParse(value);
  return read.success ? read.data : 'unreadable';
}

const profileOf = (object: typeof z.object | typeof z.strictObject) => object({
  tier: z.enum(REASONING_TIERS), model: z.string(), effort: z.nullable(z.string()),
  sources: object({ tier: z.enum(['task', 'task-override']), model: z.enum(['default', 'configured', 'task-pin']) }),
  /** The model the claiming worker's harness listed `model` as resolving to, where it listed a different one. */
  resolvesTo: z.optional(z.string()),
});

/** What the sender and the reader hold alike. */
const fields = {
  projectId: text, id: text, task: text,
  instruction: z.nullable(z.string()),
  /** The standing rules the runner writes as the run's instructions file; null where the prompt is the whole instruction. */
  instructions: z.nullable(z.string()),
  harness: text,
  runToken: z.string().check(z.regex(MYCO_TOKENS.run.pattern)),
  attemptId: text,
  credentialEnv: z.record(z.string(), z.string()),
  /** How long laying out the source may take, sent with it. */
  preparationTimeoutMs: z.optional(z.int().check(z.nonnegative())),
  /** The run's own budget, as the server decided it. The runner keeps to it; the server enforces it. */
  timeoutSeconds: z.number().check(z.nonnegative()),
};

/** What a server sends: these fields and no others. */
export const claimedRun = z.strictObject({
  ...fields,
  profile: profileOf(z.strictObject),
  /** The login the job runs on, for a runner that uses the one a job names. */
  login: z.optional(loginOf(z.strictObject)),
  /** The source the runner lays out beside the run. */
  repository: z.optional(z.strictObject({ url: z.string(), branch: z.string(), historyDepth: z.number() })),
  leaseExpiresAt: z.number(),
});
export type ClaimedRun = Decoded<typeof claimedRun>;

/** What a runner reads. The job refuses a login or a profile it can't read by name, and the runner's own clock keeps the lease. */
const receivedRun = z.object({
  ...fields,
  profile: z.catch(z.optional(profileOf(z.object)), undefined),
  login: z.optional(z.pipe(z.unknown(), z.transform(namedLoginOf))),
  repository: z.optional(z.pipe(z.unknown(), z.transform((value, context) => {
    try { return parseRepositoryCheckoutSpec(value); } catch { context.issues.push({ code: 'custom', input: value, message: 'unreadable' }); return z.NEVER; }
  }))),
});
export type ReadRun = Decoded<typeof receivedRun>;

/** Read a claimed run, or name the field that can't be read. Fields this runner does not know are left out. */
export function readClaimedRun(value: unknown): { run: ReadRun } | { unreadable: string } {
  const read = receivedRun.safeParse(value);
  return read.success ? { run: read.data } : { unreadable: String(read.error.issues[0]?.path[0] ?? 'run') };
}
