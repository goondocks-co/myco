/** `GET /api/agents`: the list, its logins, how each entry stands on each runner, and what moved or stopped. */
import { AGENT_WORK_TASKS, passedAgent } from '@goondocks/myco-shared/agent-work';
import { NAMED_LOGIN_CAPABILITY, RUNNER_SIGN_IN_CAPABILITY, type AgentEntry, type AgentsList, type EntryStanding, type ListNotice, type LoginKind, type RunnerOnList } from '@goondocks/myco-shared/agents-list';
import { REASONING_TIERS } from '@goondocks/myco-shared/execution-profile';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import { offersAgentInstalled } from '@goondocks/myco-shared/runner-fleet';
import type { ServerEnv } from './adapters.js';
import { entriesFor, lastWorked, loginPays, standingDown, type ListEntry, type TierChoices } from './agent-list.js';
import { runnerMoves } from './agent-moves.js';
import { countedRunner, runnerPlace } from './agent-standing.js';
import { knownKind, readableLogins, sealedDescriptions } from './logins.js';
import { rowReport, readWorkerFleet, type Judged, type WorkerFleetRow } from './worker-contacts.js';
import { cannotDo, claimSettings, judgeEntry, reportFacts, type LoginStep } from './worker-selection.js';
import { readLogins } from '../db/agents/logins.js';
import { applyFleetStanding, fleetSelectionContext } from '../db/runs/fleet.js';

const everyTier = (choices: TierChoices): AgentEntry['models'] => Object.fromEntries(REASONING_TIERS.map(tier => [tier, choices[tier] ?? null])) as AgentEntry['models'];
const entryOf = (entry: ListEntry): AgentEntry => ({ id: entry.id, agent: entry.agent, loginId: entry.login.id, models: everyTier(entry.models), efforts: everyTier(entry.efforts) });

/** How one entry stands on one runner: ready once it has worked there, and never said to be able on a stale report. */
async function standingOf(row: WorkerFleetRow, entry: ListEntry, settings: ReadonlyMap<string, string>, login: LoginStep<true>, judged: Judged): Promise<EntryStanding> {
  const report = rowReport(row, judged);
  const worked = lastWorked(report.list, entry);
  const takes = (row.work ?? []).filter(work => work.selected?.entry.id === entry.id).map(work => work.task);
  if (!row.recent || row.offers === null) return { entryId: entry.id, state: 'unknown', problem: null, since: null, lastWorkedAt: worked, takes: [] };
  const never = cannotDo(entry.agent);
  let reason: string | null = null;
  for (const task of AGENT_WORK_TASKS.filter(task => !never.includes(task))) {
    const answer = await judgeEntry(task, entry, report.offers, settings, report.list, login, reportFacts(report));
    if ('reason' in answer) { reason = answer.reason; break; }
  }
  return { entryId: entry.id, state: reason !== null ? 'cannot' : worked === null ? 'untested' : 'ready', problem: reason === null ? null : passedAgent(reason, runnerPlace(row)),
    since: reason === null ? null : standingDown(report.list, entry.login)?.since ?? null, lastWorkedAt: worked, takes };
}

/** What moved or stopped on each runner in contact, joined where runners agree, the ones that cost by use first. */
async function listNotices(env: ServerEnv, fleet: readonly WorkerFleetRow[], judged: Judged, now: number): Promise<ListNotice[]> {
  const describe = sealedDescriptions(env);
  const notices = new Map<string, ListNotice>();
  const note = (key: unknown[], runnerId: string, notice: Omit<ListNotice, 'runnerIds'>) => {
    const known = notices.get(JSON.stringify(key));
    if (known === undefined) { notices.set(JSON.stringify(key), { ...notice, runnerIds: [runnerId] }); return; }
    if (!known.runnerIds.includes(runnerId)) known.runnerIds.push(runnerId);
    known.since = Math.min(known.since, notice.since);
    known.waiting = [...new Set([...known.waiting, ...notice.waiting])];
  };
  for (const row of fleet.filter(countedRunner)) {
    const work = row.work ?? [], runnerId = row.runner!.id, list = rowReport(row, judged).list;
    const waiting = work.filter(({ selected }) => selected === null).map(({ task }) => task);
    if (work.length > 0 && waiting.length === work.length) {
      const first = work.flatMap(({ passed }) => passed).find(candidate => candidate.entry !== null);
      if (first?.entry == null) continue;
      note(['stopped', first.entry.id, first.reason], runnerId, { kind: 'stopped', entryId: first.entry.id, toEntryId: null, billed: false, waiting,
        since: standingDown(list, first.entry.login)?.since ?? row.runnerDetails?.readiness.observedAt ?? row.lastSeenAt });
      continue;
    }
    for (const move of await runnerMoves(env.db, row)) {
      note(['moved', move.from.id, move.to.id, move.reason], runnerId, { kind: 'moved', entryId: move.from.id, toEntryId: move.to.id, waiting,
        billed: loginPays(await knownKind(move.to.login, describe)) === 'use', since: move.since ?? standingDown(list, move.from.login)?.since ?? now });
    }
  }
  return [...notices.values()].sort((a, b) => Number(b.billed) - Number(a.billed) || a.since - b.since);
}

/** The list as an administrator reads it, from one read of the fleet and the claim's own judgement of every entry. */
export async function readAgentsList(env: ServerEnv, now: number): Promise<AgentsList> {
  const selection = fleetSelectionContext(env, true, now);
  const [judged, settings, records, every] = await Promise.all([selection.judged(), claimSettings(env), readLogins(env.db), readWorkerFleet(env.db, { kind: 'unrestricted' }, now)]);
  const { lists } = judged;
  const fleet = every.filter(row => row.runner !== null && row.runner.state !== 'removed');
  await applyFleetStanding(env, fleet, now, selection);
  const following = fleet.filter(row => !lists.own.has(row.runner!.id));
  const entries = [...new Map([...lists.entries, ...following.flatMap(row => entriesFor(lists, row.runner!.id, row.offers ?? []))].map(entry => [entry.id, entry])).values()];
  const runners = await Promise.all(fleet.map(async (row): Promise<RunnerOnList> => {
    const { id, name } = row.runner!, own = lists.own.get(id);
    const hands: LoginKind[] = ['token', 'api-key', 'machine-sign-in'];
    if ([NAMED_LOGIN_CAPABILITY, RUNNER_SIGN_IN_CAPABILITY].every(capability => row.capabilities?.includes(capability))) hands.push('runner-sign-in');
    return { id, name, connected: row.recent, ownList: own !== undefined, hands,
      agents: (row.offers ?? []).filter(offer => offersAgentInstalled(offer, offer.id)).map(offer => offer.id),
      standings: await Promise.all((own ?? entries).map(entry => standingOf(row, entry, settings, selection.login, judged))),
      // A list left empty on purpose has no work waiting on it.
      waiting: !row.recent || own?.length === 0 ? [] : (row.work ?? []).filter(work => work.selected === null).map(work => work.task) };
  }));
  const ownLists = [...lists.own].filter(([id]) => fleet.some(row => row.runner!.id === id));
  return { revision: lists.revision, entries: entries.map(entryOf), cannotDo: Object.fromEntries(Object.keys(HARNESS_CREDENTIALS).map(agent => [agent, cannotDo(agent)])), ownLists: Object.fromEntries(ownLists.map(([id, own]) => [id, own.map(entryOf)])),
    logins: await readableLogins(env, lists, [...entries, ...ownLists.flatMap(([, own]) => own)], records), runners, notices: await listNotices(env, fleet, judged, now) };
}
