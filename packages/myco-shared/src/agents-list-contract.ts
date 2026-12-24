import * as z from 'zod/mini';
import type { AgentsList } from './agents-list.js';
import { LOGIN_KINDS } from './agents-list.js';

const tiers = z.strictObject({ low: z.nullable(z.string()), default: z.nullable(z.string()), high: z.nullable(z.string()) });
const passed = z.strictObject({ agent: z.nullable(z.string()), reason: z.string(), words: z.string() });
const entry = z.strictObject({ id: z.string(), agent: z.string(), loginId: z.string(), models: tiers, efforts: tiers });
const login = z.strictObject({
  id: z.string(), provider: z.string(), kind: z.enum(LOGIN_KINDS), name: z.string(), pays: z.enum(['plan', 'use', 'unknown']),
  masked: z.nullable(z.string()), readable: z.boolean(), endsAt: z.nullable(z.number()), lastWorkedAt: z.nullable(z.number()),
  usedBy: z.strictObject({ entries: z.array(z.string()), other: z.array(z.string()) }),
});
const standing = z.strictObject({
  entryId: z.string(), state: z.enum(['ready', 'untested', 'cannot', 'unknown']), problem: z.nullable(passed),
  since: z.nullable(z.number()), lastWorkedAt: z.nullable(z.number()), takes: z.array(z.string()),
});
const runner = z.strictObject({
  id: z.string(), name: z.string(), connected: z.boolean(), ownList: z.boolean(), standings: z.array(standing),
  waiting: z.array(z.string()), agents: z.array(z.string()), hands: z.array(z.enum(LOGIN_KINDS)),
});
const notice = z.strictObject({
  kind: z.enum(['moved', 'stopped']), runnerIds: z.array(z.string()), entryId: z.string(), toEntryId: z.nullable(z.string()),
  since: z.number(), billed: z.boolean(), waiting: z.array(z.string()),
});
const answer: z.ZodMiniObject & { _zod: { output: AgentsList } } = z.strictObject({
  revision: z.number(), entries: z.array(entry), cannotDo: z.record(z.string(), z.array(z.string())), ownLists: z.record(z.string(), z.array(entry)),
  logins: z.array(login), runners: z.array(runner), notices: z.array(notice),
});

/** `GET /api/agents` and the agent tools' `agents`: exactly the agreed fields, so nothing else a login holds is ever answered. */
export const agentsListContract = { options: z.object({}), answer };
