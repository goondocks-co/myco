/** Who does Myco's work, in words: each login and who pays, how each entry stands on the runners, and what a test found. */
import { AGENT_TEST_CAPABILITY, type AgentEntry, type AgentsList, type AgentTest, type EntryStanding, type Login, type LoginKind, type LoginPays, type ListNotice, type RunnerOnList } from '@goondocks/myco-shared/agents-list';
import { AGENT_WORK_TASKS } from '@goondocks/myco-shared/agent-work';
import { HARNESS_CREDENTIALS, credentialKind } from '@goondocks/myco-shared/harness-providers';
import type { LoginFailure } from '@goondocks/myco-shared/run-diagnostic';
import { loginHoldFailure } from '@goondocks/myco-shared/run-holds';
import type { RunnerFleetRecord } from '@goondocks/myco-shared/runner-fleet';
import { taskWords } from '@goondocks/myco-shared/task-words';
import { dayWords } from '@goondocks/myco-shared/time-words';
import type { Tone } from '../../../design';
import { harnessLabel } from '../../../lib/harness';
import { providerLabel } from '../../../lib/providers';
import { article } from '../../../lib/quick-jobs-hold';
import { listed, sinceWords, whenWithTime } from '../../today/words';

export const capital = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);

const ACCOUNT: Readonly<Record<string, string>> = { anthropic: 'a Claude account', openai: 'a ChatGPT account' };
type HeldLogin = Pick<Login, 'kind' | 'provider'>;
/** A login beside its name in a sentence. How an account is billed is not said, because Myco can't know it. */
export const loginIs = (login: HeldLogin): string => login.kind === 'machine-sign-in' ? 'by whoever is signed in there'
  : login.kind === 'api-key' ? 'billed for use' : ACCOUNT[login.provider] ?? 'an account';
/** What a login uses, on its own row. */
export const loginUses = (login: HeldLogin): string => login.kind === 'machine-sign-in' ? loginIs(login) : `uses ${login.kind === 'api-key' ? 'an API key' : loginIs(login)}`;

/** Kinds of work as one phrase: "updating the code map and curating stale plans". */
export const kindsWords = (tasks: readonly string[]): string => listed(tasks.map((task) => taskWords(task).doing));

/** That kinds of work wait: "Updating the code map waits". */
const waitWords = (tasks: readonly string[]): string => `${capital(kindsWords(tasks))} ${tasks.length === 1 ? 'waits' : 'wait'}`;

/** What an entry's agent takes, whether or not it can run now. */
export const canDoWords = (cannotDo: readonly string[]): string => cannotDo.length === 0 ? 'Does every job.' : `Does everything except ${kindsWords(cannotDo)}.`;

const MONTH_MS = 30 * 86_400_000;
/** When a login ends, from a month before; null where that is not known or further off. */
export function endWords(login: Login | undefined, now: number): string | null {
  if (login?.endsAt == null || login.endsAt - now > MONTH_MS) return null;
  return login.endsAt <= now ? `This login ended ${dayWords(login.endsAt, now)}.` : `This login ends ${dayWords(login.endsAt, now)}. Give it a new one before then.`;
}

/** A login that failed is fixed with another; these reasons are about the agent, its models or the runner. */
const NOT_THE_LOGIN = ['agent_missing', 'installation_refused', 'runner_update_needed', 'model_not_offered', 'no_model_for_tier', 'profile_unsupported', 'invalid_task_tier', 'source_read_unavailable'];
export const loginIsTheProblem = (standing: Pick<EntryStanding, 'problem'>): boolean =>
  !NOT_THE_LOGIN.some((code) => standing.problem?.reason === code || standing.problem?.reason.startsWith(`${code}:`));

/** A runner that reported what it can do, and not that it can run a test. */
export const needsUpdate = (record: Pick<RunnerFleetRecord, 'capabilities'> | undefined): boolean =>
  record?.capabilities != null && !record.capabilities.includes(AGENT_TEST_CAPABILITY);

/** The runners a list is for: one runner's own, or every runner that has none of its own. */
export const runnersOf = (list: AgentsList, scope: string | null): RunnerOnList[] =>
  list.runners.filter((runner) => (scope === null ? !runner.ownList : runner.id === scope));
/** Where a runner's own list sits on Settings › Agents. */
export const ownListAnchor = (runnerId: string): string => `agents-${runnerId}`;
export const entriesOf = (list: AgentsList, scope: string | null): AgentEntry[] => (scope === null ? list.entries : list.ownLists[scope] ?? []);
export const loginOf = (list: AgentsList, entry: AgentEntry): Login | undefined => list.logins.find((login) => login.id === entry.loginId);

/** The first entry that takes work on a runner now, or null where none does. */
export const doerOn = (runner: RunnerOnList): string | null => runner.standings.find((standing) => standing.state !== 'cannot' && standing.takes.length > 0)?.entryId ?? null;

export interface Standing {
  /** One chip per answer the runners give, named with its runners only where they differ. */
  chips: Array<{ words: string; tone: Tone }>;
  /** Whether it does the work on any runner. */
  doing: boolean;
  /** Why it can't run, where it can't, with since when. */
  problems: string[];
  /** Whether another login would fix it on some runner. */
  needsLogin: boolean;
  /** Work it takes although another entry comes first. */
  also: string | null;
  lastWorkedAt: number | null;
}

/** How an entry stands on the runners its list is for: those in contact, or all of them where none is. */
export function standingOf(entry: AgentEntry, runners: readonly RunnerOnList[], options: { works: boolean; now: number }): Standing {
  const inContact = runners.filter((runner) => runner.connected);
  const read = inContact.length > 0 ? inContact : runners;
  const seen = read.map((runner) => {
    const standing = runner.standings.find((each) => each.entryId === entry.id);
    const first = doerOn(runner) === entry.id;
    const answer: { words: string; tone: Tone } = standing === undefined || !runner.connected || standing.state === 'unknown' ? { words: 'Not known', tone: 'neutral' }
      : standing.state === 'cannot' ? { words: 'Can’t run', tone: 'bad' }
      : standing.state === 'untested' ? { words: 'Not tried yet', tone: 'neutral' }
      : first ? { words: options.works ? 'Doing the work' : 'First in line', tone: 'ok' }
      : { words: 'Ready to take over', tone: 'neutral' };
    return { runner, standing, first, answer };
  });
  const answers = [...new Map(seen.map(({ answer }) => [answer.words, answer])).values()];
  const named = (words: string) => listed(seen.filter(({ answer }) => answer.words === words).map(({ runner }) => runner.name));
  const stopped = seen.filter(({ answer }) => answer.words === 'Can’t run');
  const why = new Map<string, { runners: string[]; since: number | null }>();
  for (const { runner, standing } of stopped) {
    const words = standing!.problem?.words ?? 'It can’t run, and the runner gave no reason.';
    const known = why.get(words);
    if (known === undefined) why.set(words, { runners: [runner.name], since: standing!.since });
    else { known.runners.push(runner.name); known.since = known.since === null || standing!.since === null ? null : Math.min(known.since, standing!.since); }
  }
  const differ = answers.length > 1 || why.size > 1;
  const takesToo = seen.filter(({ standing, first }) => !first && standing !== undefined && standing.state !== 'cannot' && standing.takes.length > 0);
  const also = [...new Set(takesToo.flatMap(({ standing }) => standing!.takes))];
  const worked = runners.flatMap((runner) => runner.standings.filter((each) => each.entryId === entry.id && each.lastWorkedAt !== null).map((each) => each.lastWorkedAt!));
  return {
    chips: answers.length === 0 ? [{ words: 'Not known', tone: 'neutral' }]
      : answers.map(({ words, tone }) => ({ words: answers.length > 1 ? `${words} on ${named(words)}` : words, tone })),
    doing: seen.some(({ first, answer }) => first && answer.words !== 'Not known'),
    problems: [...why].map(([words, { runners: on, since }]) => `${differ ? `On ${listed(on)}: ` : ''}${words}${since === null ? '' : ` ${capital(sinceWords(since, options.now))}.`}`),
    needsLogin: stopped.some(({ standing }) => loginIsTheProblem(standing!)),
    also: also.length === 0 ? null : `Takes ${kindsWords(also)} now, because the ones above it can’t.`,
    lastWorkedAt: worked.length === 0 ? null : Math.max(...worked),
  };
}

/** What the login that took over on a runner is, in words, or null while the list is not read or doesn't say. */
export function takenOverLogin(list: AgentsList | undefined, moved: { runnerId: string; to: string; toLogin: string }): string | null {
  if (list === undefined) return null;
  const own = list.runners.find((runner) => runner.id === moved.runnerId)?.ownList === true;
  const logins = entriesOf(list, own ? moved.runnerId : null).filter((entry) => entry.agent === moved.to).map((entry) => loginOf(list, entry));
  const said = new Set(logins.filter((login) => login?.name === moved.toLogin).map((login) => loginIs(login!)));
  return said.size === 1 ? [...said][0]! : null;
}

/** The rule work follows, above the list it is about. */
export function ruleWords(entries: readonly AgentEntry[]): string {
  if (entries.length === 0) return 'Myco learns from your sessions with a coding agent on your own machine. Choose one to start.';
  if (entries.length === 1) return `If ${harnessLabel(entries[0]!.agent)} can’t run, work waits and Myco tells you. Add a backup to keep it going.`;
  return 'Myco uses the first one that can run. If it can’t, work moves to the next by itself, and moves back when the first can run again.';
}

/** An entry's agent, with its login where the list names the agent more than once. */
export function entryName(list: AgentsList, entry: AgentEntry, among: readonly AgentEntry[]): string {
  const agent = harnessLabel(entry.agent);
  const login = loginOf(list, entry);
  return login !== undefined && among.filter((each) => each.agent === entry.agent).length > 1 ? `${agent} (${login.name})` : agent;
}

/** A notice above the list: what happened, when, what work uses now and what waits. */
export function noticeWords(notice: ListNotice, list: AgentsList, now: number): { title: string; text: string } {
  const runners = list.runners.filter((runner) => notice.runnerIds.includes(runner.id));
  const everywhere = list.runners.filter((runner) => runner.connected).every((runner) => notice.runnerIds.includes(runner.id));
  const on = everywhere || runners.length === 0 ? '' : ` on ${listed(runners.map((runner) => runner.name))}`;
  if (notice.kind === 'stopped') {
    const worked = runners.some((runner) => runner.standings.some((standing) => standing.lastWorkedAt !== null));
    return { title: worked ? `Myco’s work has stopped${on}` : `No agent can do Myco’s work yet${on}`, text: `Nothing on the list can run${on === '' ? '' : ' there'}, so finished sessions wait. Nothing is lost.` };
  }
  const all = [...list.entries, ...Object.values(list.ownLists).flat()];
  const from = all.find((entry) => entry.id === notice.entryId);
  const to = all.find((entry) => entry.id === notice.toEntryId);
  const fromName = from === undefined ? 'the first on the list' : entryName(list, from, all);
  const toName = to === undefined ? 'The next on the list' : entryName(list, to, all);
  const problem = runners.flatMap((runner) => runner.standings).find((standing) => standing.entryId === notice.entryId && standing.problem !== null)?.problem?.words;
  const login = to === undefined ? undefined : loginOf(list, to);
  return {
    title: `${toName} took over from ${fromName}${on} ${whenWithTime(notice.since, now)}`,
    text: [
      problem ?? null,
      login === undefined ? null : `Work now uses ${login.name}, ${loginIs(login)}.`,
      notice.waiting.length === 0 ? null : `${waitWords(notice.waiting)}, because ${toName} can’t do it.`,
    ].filter((part) => part !== null).join(' '),
  };
}

/** A way to give an agent a login: one already here, or a new one of a kind. */
export interface LoginChoice {
  id: string;
  title: string;
  detail: string;
  pays: LoginPays;
  kind: LoginKind;
  /** A login already here. */
  saved?: Login;
  /** What a new one is called until the person names it. */
  name: string;
  /** What to paste, where the kind has a value. */
  paste?: { label: string; how: string | null; command?: string };
}

/** The runners in contact that have the agent; a test of it runs on one of them. */
export const runnersWith = (runners: readonly RunnerOnList[], agent: string): RunnerOnList[] => runners.filter((runner) => runner.connected && runner.agents.includes(agent));

/**
 * Every login the agent could use on these runners: the ones here first, then each kind some runner carries. `taken`
 * are logins the agent already uses in this list, which adding again would change nothing.
 */
export function loginChoices(agent: string, runners: readonly RunnerOnList[], logins: readonly Login[], used: readonly AgentEntry[], taken: ReadonlySet<string>): LoginChoice[] {
  const declared = HARNESS_CREDENTIALS[agent];
  if (declared === undefined) return [];
  const has = runnersWith(runners, agent);
  const hands = new Set(has.flatMap((runner) => runner.hands));
  const accepts = declared.slot === null ? [] : declared.accepts ?? ['api-key'];
  const provider = providerLabel(declared.provider);
  const name = harnessLabel(agent);
  const short = name.replace(/ Code$/, '');
  const where = has.length === 1 ? has[0]!.name : 'each runner';
  const fits = (login: Login): boolean => login.readable && hands.has(login.kind) && !taken.has(login.id) && (
    login.kind === 'token' ? login.provider === declared.provider && accepts.includes('subscription')
      : login.kind === 'api-key' ? login.provider === declared.provider && accepts.includes('api-key')
      : used.some((entry) => entry.agent === agent && entry.loginId === login.id));
  const kinds: LoginChoice[] = [
    ...(accepts.includes('subscription') ? [{ id: 'token', kind: 'token' as const, pays: 'unknown' as const, title: 'A Claude subscription', name: 'Claude subscription', detail: 'Uses that account. Lasts one year.',
      paste: { label: 'Token', how: 'On a computer signed in to that subscription, run this and paste what it prints.', command: 'claude setup-token' } }] : []),
    ...(declared.provider === 'openai' ? [{ id: 'runner-sign-in', kind: 'runner-sign-in' as const, pays: 'unknown' as const, title: 'A ChatGPT plan', name: 'ChatGPT plan', detail: 'Uses that account. Myco gets a sign-in of its own, apart from yours.' }] : []),
    ...(accepts.includes('api-key') ? [{ id: 'api-key', kind: 'api-key' as const, pays: 'use' as const, title: `${capital(article(provider))} ${provider} API key`, name: `${provider} API key`,
      detail: declared.provider === 'openai' ? `Billed for use. The monthly credits that come with ChatGPT don’t cover ${name}.` : 'Billed for use.', paste: { label: 'API key', how: null } }] : []),
    { id: 'machine-sign-in', kind: 'machine-sign-in', pays: 'unknown', title: `The ${short} sign-in already on ${where}`, name: `${short} sign-in on ${where}`, detail: 'Nothing to enter. It stops when that sign-in ends.' },
  ];
  return [
    ...logins.filter(fits).map((login): LoginChoice => ({ id: `saved:${login.id}`, kind: login.kind, pays: login.pays, title: login.name, name: login.name, saved: login,
      detail: `Already here${login.masked === null ? '' : `, ${login.masked}`}. ${capital(loginUses(login))}.` })),
    ...kinds.filter((choice) => hands.has(choice.kind)),
  ];
}

/** Why a pasted value is not the kind chosen, or null. A token and a key are paid for in different ways, so neither passes as the other. */
export function pasteRefusal(choice: LoginChoice, agent: string, value: string): string | null {
  if (choice.paste === undefined || HARNESS_CREDENTIALS[agent]?.provider !== 'anthropic') return null;
  const kind = credentialKind(value);
  if (choice.kind === 'token' && kind !== 'subscription') return 'That isn’t what claude setup-token prints. If it is an API key, choose “An Anthropic API key”.';
  if (choice.kind === 'api-key' && kind !== 'api-key') return 'That is a subscription token. Choose “A Claude subscription” for it.';
  return null;
}

/** How long a test may wait for its runner to take it. */
export const TEST_WAIT_MS = 3 * 60_000;

/** Why a login under test was not taken: said for a login not in use yet, where the list's words speak of one that is. A machine's own sign-in keeps the words that say how to sign in there. */
const REFUSED_WORDS: Readonly<Record<LoginFailure, string>> = {
  invalid_key: 'The login was refused.',
  signed_out: 'The sign-in wasn’t approved.',
  out_of_credit: 'The login has no credit left. Add credit with the provider, then test it again.',
  usage_limit: 'The login has reached its usage limit. Test it again once the limit resets.',
};
function testRefusalWords(problem: AgentTest['problem']): string | null {
  const failure = loginHoldFailure(problem?.reason ?? null);
  return failure === null || problem!.reason.includes(':machine-sign-in:') ? null : REFUSED_WORDS[failure];
}

/** What ended a test without a login that works, in one line, or null while it runs or once it worked. */
export function testProblem(test: AgentTest, waitedOut: boolean): { title: string; text: string; login: boolean; /** False where Myco could not run it, so no step is at fault. */ ran?: boolean } | null {
  const agent = test.problem?.agent == null ? null : harnessLabel(test.problem.agent);
  if (waitedOut) return { title: 'The test didn’t start', text: `${test.runnerName} didn’t take the test. It may be asleep, or busy with a long job. Nothing was changed.`, login: false };
  if (test.state !== 'failed') return null;
  const notRun = test.problem?.reason.endsWith(':not_run') === true;
  const login = !notRun && test.done.includes('agent') && !test.done.includes('login');
  return {
    title: notRun ? 'The test didn’t run' : login ? 'That login didn’t work' : `${agent ?? 'The agent'} didn’t work`,
    text: `${testRefusalWords(test.problem) ?? test.problem?.words ?? 'The runner gave no reason.'} Nothing was changed.`,
    login, ran: !notRun,
  };
}

/** Every kind of work no entry takes on a runner, as its row says it; null where none waits. */
export const waitingWords = (runner: RunnerOnList): string | null =>
  runner.waiting.length === 0 || AGENT_WORK_TASKS.every((task) => runner.waiting.includes(task)) ? null : `${waitWords(runner.waiting)}: nothing on the list can do it there.`;
