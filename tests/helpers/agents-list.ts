/** A stand-in for the server's list of agents and logins: it holds one list, runs tests and answers in the agreed shapes. */
import {
  RUNNER_SIGN_IN_CAPABILITY, AGENT_TEST_CAPABILITY, NAMED_LOGIN_CAPABILITY,
  type AgentEntry, type AgentsList, type AgentTest, type EntryStanding, type Login, type LoginKind, type RunnerOnList, type SaveAgents, type SaveRefusal, type StartTest,
} from '../../packages/myco-shared/src/agents-list.ts';
import { AGENT_WORK_TASKS, passedAgent } from '../../packages/myco-shared/src/agent-work.ts';
import { loginFailed, testFailed } from '../../packages/myco-shared/src/run-holds.ts';

export type Situation = 'working' | 'ended' | 'stopped' | 'first-visit';
const NONE = { low: null, default: null, high: null };
const MERGING = ['curate-spores', 'curate-plans'];
const PROVIDER: Record<string, string> = { 'claude-code': 'anthropic', codex: 'openai', opencode: 'anthropic', antigravity: 'google' };
const refusal = (reason: SaveRefusal, detail: string) => ({ applied: false, reason, detail });
const PAYS: Record<LoginKind, Login['pays']> = { token: 'unknown', 'api-key': 'use', 'runner-sign-in': 'unknown', 'machine-sign-in': 'unknown' };
/** Every capability a current runner reports, for the fleet's own row of it. */
export const CURRENT_CAPABILITIES = [AGENT_TEST_CAPABILITY, NAMED_LOGIN_CAPABILITY, RUNNER_SIGN_IN_CAPABILITY];

export interface AgentsServer {
  answer(method: string, path: string, body?: unknown): { status: number; json: unknown };
  /** What was asked of it, apart from reads. */
  sent: Array<{ method: string; path: string; body: unknown }>;
  list(): AgentsList;
  /** Changes the list as another administrator would. */
  elsewhere(change?: (list: AgentsList) => void): void;
  /** How the next tests end, or that no runner takes them. */
  next: 'works' | 'refused' | 'not-taken';
}

/** What each agent never takes, as the server answers it. */
const CANNOT: Record<string, string[]> = { 'claude-code': [], codex: MERGING, opencode: [], antigravity: [] };

export function agentsServer(situation: Situation, options: { now: number; runners?: ReadonlyArray<Pick<RunnerOnList, 'id' | 'name'> & Partial<RunnerOnList>>; logins?: Partial<Login>[] }): AgentsServer {
  const { now } = options;
  const hour = 3_600_000;
  const login = (id: string, kind: LoginKind, name: string, agent: string, over: Partial<Login> = {}): Login => ({ id, provider: PROVIDER[agent]!, kind, name, pays: PAYS[kind], readable: true, endsAt: null,
    masked: kind === 'token' || kind === 'api-key' ? 'sk-…4f2a' : null, lastWorkedAt: now - hour, usedBy: { entries: [], other: [] }, ...over });
  const entry = (id: string, agent: string, loginId: string): AgentEntry => ({ id, agent, loginId, models: { ...NONE }, efforts: { ...NONE } });
  const logins: Login[] = [login('login_team', 'token', 'Team subscription', 'claude-code'), login('login_chat', 'runner-sign-in', 'ChatGPT plan', 'codex')]
    .map((each, index) => ({ ...each, ...options.logins?.[index] }));
  const known = new Map<string, AgentEntry>();
  const failed = new Set(situation === 'ended' ? ['login_team'] : situation === 'stopped' ? ['login_team', 'login_chat'] : []);
  const tests = new Map<string, AgentTest & { ends: AgentsServer['next']; agent: string }>();
  let revision = 1;
  let entries = situation === 'first-visit' ? [] : [entry('entry_1', 'claude-code', 'login_team'), ...(situation === 'working' ? [] : [entry('entry_2', 'codex', 'login_chat')])];
  const ownLists: Record<string, AgentEntry[]> = {};
  const remember = () => { for (const each of [...entries, ...Object.values(ownLists).flat()]) known.set(each.id, each); };
  remember();
  const runnerRows = options.runners ?? [{ id: 'rn_homelab', name: 'homelab-mini' }];

  const list = (): AgentsList => {
    const runners = runnerRows.map(({ id, name, ...over }): RunnerOnList => {
      const mine = ownLists[id] ?? entries;
      let left: string[] = [...AGENT_WORK_TASKS];
      const standings = mine.map((each): EntryStanding => {
        const bad = failed.has(each.loginId);
        const takes = bad ? [] : left.filter((task) => !CANNOT[each.agent]!.includes(task));
        left = left.filter((task) => !takes.includes(task));
        const agent = each.agent === 'codex' ? 'Codex' : 'Claude Code';
        return { entryId: each.id, state: bad ? 'cannot' : 'ready', takes, since: bad ? now - 20 * 60_000 : null, lastWorkedAt: now - hour,
          problem: bad ? { agent: each.agent, reason: `agent_signed_out:${each.agent}`, words: `${agent}’s login has ended.` } : null };
      });
      return { id, name, connected: true, ownList: ownLists[id] !== undefined, standings, waiting: left, agents: ['claude-code', 'codex'], hands: ['token', 'api-key', 'runner-sign-in', 'machine-sign-in'], ...over };
    });
    const [first] = entries;
    const next = entries.find((each) => !failed.has(each.loginId));
    const everywhere = runnerRows.map(({ id }) => id);
    const notice = first === undefined || next === first ? [] : [{ kind: next === undefined ? 'stopped' as const : 'moved' as const, runnerIds: everywhere, entryId: first.id, toEntryId: next?.id ?? null, since: now - 20 * 60_000,
      billed: next !== undefined && logins.find((each) => each.id === next.loginId)?.pays === 'use', waiting: next === undefined ? [...AGENT_WORK_TASKS] : CANNOT[next.agent]! }];
    const every = [...entries, ...Object.values(ownLists).flat()];
    return structuredClone({ revision, entries, cannotDo: CANNOT, ownLists, runners, notices: notice,
      logins: logins.filter((each) => every.some((one) => one.loginId === each.id)).map((each) => ({ ...each, usedBy: { ...each.usedBy, entries: every.filter((one) => one.loginId === each.id).map((one) => one.id) } })) });
  };

  const server: AgentsServer = {
    sent: [], next: 'works', list,
    elsewhere(change) { const now = list(); change?.(now); entries = now.entries; revision += 1; remember(); },
    answer(method, path, body) {
      if (method !== 'GET') server.sent.push({ method, path, body });
      if (path === '/api/agents' && method === 'GET') return { status: 200, json: list() };
      if (path === '/api/agents/tests' && method === 'POST') {
        const asked = body as StartTest;
        let used = 'id' in asked.login ? asked.login.id : null;
        if (!('id' in asked.login)) {
          used = `login_${logins.length + 1}`;
          logins.push(login(used, asked.login.kind, asked.login.name, asked.agent));
        }
        const runner = list().runners.find((each) => each.id === asked.runnerId) ?? list().runners[0]!;
        const test = { id: `test_${tests.size + 1}`, runnerId: runner.id, runnerName: runner.name, loginId: used!, done: [], state: 'waiting' as const, problem: null, ends: server.next, agent: asked.agent,
          approve: 'kind' in asked.login && asked.login.kind === 'runner-sign-in' ? { url: 'https://auth.openai.com/codex/device', code: 'SAMPLE-47', endsAt: now + 15 * 60_000 } : null };
        tests.set(test.id, test);
        return { status: 201, json: test };
      }
      const test = tests.get(path.replace('/api/agents/tests/', ''));
      if (test !== undefined && method === 'DELETE') {
        Object.assign(test, { state: 'failed', approve: null, problem: passedAgent(testFailed(test.agent, 'cancelled'), { runner: test.runnerName }) });
        return { status: 200, json: test };
      }
      if (test !== undefined) {
        const { ends, agent } = test;
        if (ends === 'refused') Object.assign(test, { state: 'failed', done: ['agent'], problem: passedAgent(loginFailed(agent, 'token', 'invalid_key'), { runner: test.runnerName }) });
        else if (ends === 'works') Object.assign(test, { state: 'worked', done: ['agent', 'login', 'job'], approve: null });
        return { status: 200, json: test };
      }
      if (path === '/api/agents' && method === 'PUT') {
        const saved = body as SaveAgents;
        if (saved.revision !== revision) return { status: 409, json: refusal('conflict', 'The list changed since it was read') };
        const next = saved.entries?.map((each, index): AgentEntry => {
          const was = each.id === undefined ? undefined : known.get(each.id);
          const proven = each.testId === undefined ? undefined : tests.get(each.testId);
          if (proven !== undefined) failed.delete(proven.loginId);
          return { ...entry(each.id ?? `entry_${revision}_${index}`, each.agent, proven?.loginId ?? was!.loginId), models: each.models ?? { ...NONE }, efforts: each.efforts ?? { ...NONE } };
        });
        const all = [...entries, ...Object.values(ownLists).flat()];
        const billed = (next ?? []).map((each) => logins.find((one) => one.id === each.loginId)!)
          .filter((each) => each.pays === 'use' && !all.some((one) => one.loginId === each.id) && !(saved.acceptBilled ?? []).includes(each.id));
        if (billed.length > 0) return { status: 409, json: { ...refusal('billed_login_not_accepted', 'A login is billed for use'), logins: billed.map(({ id, name }) => ({ id, name, runners: runnerRows.map((runner) => runner.name) })) } };
        if (saved.runnerId === undefined) entries = next ?? [];
        else if (next === undefined) delete ownLists[saved.runnerId];
        else ownLists[saved.runnerId] = next;
        revision += 1;
        remember();
        return { status: 200, json: { applied: true, revision } };
      }
      return { status: 404, json: { error: 'not_found' } };
    },
  };
  return server;
}
