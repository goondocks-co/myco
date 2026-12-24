/**
 * The one ordered list of who does Myco's work: each entry is an agent, the login it uses and its models. The server,
 * the runner and the dashboard read and write it in these shapes; nothing here carries a login's value.
 */
import type { ReasoningTier } from './execution-profile.js';
import type { PassedAgent } from './agent-work.js';

/**
 * How a login is held. `token` and `api-key` are sealed on the server. `runner-sign-in` is Myco's own sign-in, kept in
 * a folder of the runner's; `machine-sign-in` is the person's, already on that machine. Neither of those is ever sent here.
 */
export const LOGIN_KINDS = ['token', 'api-key', 'runner-sign-in', 'machine-sign-in'] as const;
export type LoginKind = (typeof LOGIN_KINDS)[number];
/** How a login is billed, as far as its kind says: an API key for its use. An account can be on a plan, billed for use, or both. */
export type LoginPays = 'use' | 'unknown';

/** A login as an administrator reads it. */
export interface Login {
  id: string;
  provider: string;
  kind: LoginKind;
  /** The owner's name for it. */
  name: string;
  pays: LoginPays;
  /** First and last characters of a sealed value; null for a sign-in, or for a value too short to show. */
  masked: string | null;
  /** Whether a sealed value opens on this server; true for a sign-in. */
  readable: boolean;
  /** When it ends, where known. */
  endsAt: number | null;
  /** The last time a job or a test finished on it. */
  lastWorkedAt: number | null;
  /** The parts of Myco that use it: entries by id, and other uses in words. */
  usedBy: { entries: string[]; other: string[] };
}

export interface AgentEntry {
  id: string;
  agent: string;
  loginId: string;
  models: Record<ReasoningTier, string | null>;
  efforts: Record<ReasoningTier, string | null>;
}

/** `ready` has worked there with this login, models and agent version; `untested` has not; `unknown` has no fresh report. */
export type EntryState = 'ready' | 'untested' | 'cannot' | 'unknown';
export interface EntryStanding {
  entryId: string;
  state: EntryState;
  /** The coded reason, its words and the fix, while `cannot`. */
  problem: PassedAgent | null;
  since: number | null;
  lastWorkedAt: number | null;
  /** The kinds of work it takes next on this runner. */
  takes: string[];
}

export interface RunnerOnList {
  id: string;
  name: string;
  connected: boolean;
  /** Whether it follows a list of its own instead of the server's. */
  ownList: boolean;
  /** In list order. */
  standings: EntryStanding[];
  /** Kinds of work no entry can take on this runner. */
  waiting: string[];
  /** Installed agents, and the ways of handing over a login this runner carries out. */
  agents: string[];
  hands: LoginKind[];
}

/** What needs saying above the list: work moved to a later entry, or stopped. One per runner and cause. */
export interface ListNotice {
  kind: 'moved' | 'stopped';
  runnerIds: string[];
  /** The entry to give a new login. */
  entryId: string;
  /** The entry doing the work instead, when it moved. */
  toEntryId: string | null;
  since: number;
  /** Whether the move put work on a login billed for use. */
  billed: boolean;
  /** Kinds of work that wait meanwhile. */
  waiting: string[];
}

/** `GET /api/agents`, administrators only. */
export interface AgentsList {
  /** Moves with every change of an entry, its order or its login. A write carries the revision it started from. */
  revision: number;
  entries: AgentEntry[];
  /** Kinds of work each agent never takes, by task: for every agent that could be listed. */
  cannotDo: Record<string, string[]>;
  /** A runner's own list, by runner id. An empty one means no agent work there. */
  ownLists: Record<string, AgentEntry[]>;
  logins: Login[];
  runners: RunnerOnList[];
  notices: ListNotice[];
}

/**
 * `POST /api/agents/tests`. Tries an agent with a login before anything is saved. A new value is sealed at once as a
 * draft that no work can use, and is deleted when it is not saved within `DRAFT_LOGIN_MS`.
 */
export interface StartTest {
  agent: string;
  login: { id: string } | { kind: LoginKind; name: string; value?: string };
  /** Where to try it; the first runner in contact that has the agent when absent. */
  runnerId?: string;
}
export const DRAFT_LOGIN_MS = 15 * 60_000;

export const TEST_STEPS = ['agent', 'login', 'job'] as const;
export type TestStep = (typeof TEST_STEPS)[number];
/** `GET /api/agents/tests/:id`, and `DELETE`, which cancels one still going. Steps finish in order; the first that fails ends the test. */
export interface AgentTest {
  id: string;
  runnerId: string;
  runnerName: string;
  loginId: string;
  done: TestStep[];
  state: 'waiting' | 'running' | 'worked' | 'failed';
  /** For a sign-in a person approves elsewhere: the page, the code and when it ends. */
  approve: { url: string; code: string; endsAt: number } | null;
  /** What went wrong and the fix; never the agent's raw output. */
  problem: PassedAgent | null;
}

/**
 * `PUT /api/agents`: the whole list at once, so adding, moving, removing and undoing are one write. An entry with
 * `testId` takes the login that test proved. Leaving an entry out removes it; naming a removed id brings it back.
 */
export interface SaveAgents {
  revision: number;
  /** The runner whose own list this is; the server's list when absent. Null entries return it to the server's list. */
  runnerId?: string;
  entries: Array<{ id?: string; testId?: string; agent: string; models?: AgentEntry['models']; efforts?: AgentEntry['efforts'] }> | null;
  /** Logins billed for use that this list lets work reach for the first time, which the person has been told about. */
  acceptBilled?: string[];
}
export const SAVE_REFUSALS = ['revision_required', 'conflict', 'test_not_passed', 'test_expired', 'billed_login_not_accepted', 'login_not_for_agent'] as const;
export type SaveRefusal = (typeof SAVE_REFUSALS)[number];

/** A runner that reports this runs a test as a job; one that does not is shown as needing an update. */
export const AGENT_TEST_CAPABILITY = 'agent-test';
/** A runner that reports this uses the login each job names; one that does not is offered only today's ways. */
export const NAMED_LOGIN_CAPABILITY = 'named-login';
/** A runner that reports this can sign an agent in to a folder of its own, with a person approving it elsewhere. */
export const RUNNER_SIGN_IN_CAPABILITY = 'runner-sign-in';

/** On a claimed job, for a runner that reports `NAMED_LOGIN_CAPABILITY`: which login it runs on. A sealed value travels as the job's credential, as before. */
export interface JobLogin { id: string; kind: LoginKind }

/** A claimed test, told apart from work by its kind: no Project, no session, nothing stored from it. */
export interface TestJob {
  testId: string;
  agent: string;
  login: JobLogin;
  model: string;
  effort: string | null;
  /** Sign in to the runner's own folder for this login first, and report what a person must approve. */
  signIn: boolean;
}
/** `POST /worker/agent-tests/:id`, from the runner that claimed it. `problem` is a coded reason, never output. */
export interface TestReport {
  done: TestStep[];
  state: 'running' | 'worked' | 'failed';
  approve?: AgentTest['approve'];
  problem?: string;
}
