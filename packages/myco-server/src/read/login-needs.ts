import { harnessName } from '@goondocks/myco-shared/execution-profile';
import { holdSentence, loginFailed, AGENTS_PLACE } from '@goondocks/myco-shared/run-holds';
import { standingDown, type AgentLists, type ListEntry } from '../core/agent-list.js';
import { runnerPlace } from '../core/agent-standing.js';
import type { WorkerFleetRow } from '../core/worker-contacts.js';

/** How long before a login ends its owner is told, and when they are told again. */
const ENDS_SOON_MS = [30, 7].map(days => days * 86_400_000) as [number, number];

export interface LoginNeed { key: string; what: string; why: string; at: number; information?: true }

/** Each login on a list that stands down, or that ends soon: what happened, and what fixes it. Told to administrators alone. */
export function loginNeeds(lists: AgentLists, fleet: readonly WorkerFleetRow[], now: number): LoginNeed[] {
  const needs = new Map<string, LoginNeed>();
  const lapses = (entry: ListEntry) => {
    const { login } = entry;
    if (login.endsAt === null || login.version === null || login.endsAt - now > ENDS_SOON_MS[0]) return;
    const key = `login-ends:${login.id}:${login.endsAt - now <= ENDS_SOON_MS[1] ? 'week' : 'month'}`;
    const day = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(login.endsAt);
    needs.set(key, { key, what: `${login.name} ${login.endsAt <= now ? 'ended' : 'ends'} on ${day}`, at: now,
      why: `${harnessName(entry.agent)} uses it. Give it a new one under ${AGENTS_PLACE}.` });
  };
  for (const row of fleet) {
    if (row.runner?.state !== 'enabled') continue;
    for (const entry of lists.own.get(row.runner.id) ?? lists.entries) {
      lapses(entry);
      const health = standingDown({ runnerId: row.runner.id, health: lists.health }, entry.login);
      if (health === null) continue;
      const key = `login:${health.loginId}:${health.runnerId}`;
      const waits = health.failure === 'usage_limit' || health.failure === 'out_of_credit';
      needs.set(key, { key, what: `${entry.login.name}${health.runnerId === '' ? '' : ` on ${row.runner.name}`} stopped working for ${harnessName(entry.agent)}`,
        why: holdSentence(loginFailed(entry.agent, entry.login.kind, health.failure), runnerPlace(row)) ?? '', at: health.since, ...(waits ? { information: true as const } : {}) });
    }
  }
  return [...needs.values()];
}
