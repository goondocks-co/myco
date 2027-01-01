/**
 * Trying an agent with a login: a claimed test, run the way a job is and told step by step.
 *
 * The test starts the agent through its own driver, under the confinement and with the model and effort a job would
 * have, on the login the test names, and asks it one question with one answer. `agent` is done when the program is here
 * and may be launched, `login` when its provider took the login, `job` when the answer came back right. A login to be
 * made first is made by the agent's own sign-in, and what a person must approve is reported while it waits. The test
 * reaches no Project and is given none of Myco's tools. A failure is the coded reason a job's failure would carry.
 */
import type { JobLogin, TestJob, TestReport, TestStep } from '@goondocks/myco-shared/agents-list';
import { profileSupported, type ExecutionProfile } from '@goondocks/myco-shared/execution-profile';
import type { RunDiagnosticCode } from '@goondocks/myco-shared/run-diagnostic';
import { budgetError, classifyDiagnostic, HARNESS_NO_ENDING_ERROR, harnessStoppedError, runErrorDiagnostic, workerFailedError, workerStartError } from '@goondocks/myco-shared/run-text';
import { abortable } from '@myco/utils/abortable.js';
import type { DetectedHarness } from './detect.js';
import { driverFor } from './drivers/registry.js';
import type { Driver, RunEvent } from './events.js';
import { harnessById, offerable, type Harness } from './harnesses.js';
import { discardRunDir, writeTestDir } from './mcp-config.js';
import { VALID_IDENTITY } from './run-directory.js';
import { namedLoginOf } from '@goondocks/myco-shared/claimed-run';
import { resolveLogin, type ResolvedLogin } from './run-login.js';
import type { RunnerLogins } from './runner-logins.js';
import { offTurn, type OnTurn, type TakeTurn } from './sign-in-turns.js';

/** How long the agent may take to answer, once it is its turn on the login. */
export const AGENT_TEST_TIMEOUT_SECONDS = 180;
const PROMPT = 'What is 19 plus 23? Reply with the number alone.';
const ANSWER = '42';
/** The stops that say the provider took the login and refused the work itself. */
const AFTER_LOGIN: readonly (RunDiagnosticCode | null)[] = ['out_of_credit', 'rate_limited', 'model_refused'];

/** A claimed test with the credential its login travels as. */
export interface ClaimedTest extends TestJob { credentialEnv: Record<string, string> }

/** The test a claim answered, or null where it is not one this runner can read. */
export function claimedTestOf(value: unknown, credentialEnv: unknown): ClaimedTest | null {
  if (value === null || typeof value !== 'object') return null;
  const { testId, agent, login, model, effort, signIn } = value as Record<string, unknown>;
  const named = namedLoginOf(login);
  if (typeof testId !== 'string' || !VALID_IDENTITY.test(testId) || typeof agent !== 'string' || typeof model !== 'string' || typeof signIn !== 'boolean'
    || !(effort === null || typeof effort === 'string') || named === undefined || named === 'unreadable') return null;
  const env = credentialEnv !== null && typeof credentialEnv === 'object' ? Object.entries(credentialEnv).filter((entry): entry is [string, string] => typeof entry[1] === 'string') : [];
  return { testId, agent, login: named, model, effort, signIn, credentialEnv: Object.fromEntries(env) };
}

export interface AgentTestContext {
  runRoot: string;
  mycoHome?: string;
  logins: RunnerLogins;
  takeTurn: TakeTurn;
  detect: () => Promise<readonly DetectedHarness[]>;
  /** Send one report; false where the server no longer wants the test, which ends it. */
  report: (report: TestReport) => Promise<boolean>;
  /** Call `again` at the server's heartbeat until the answer is called: a waiting test is reported again, so the server knows it is still under way. */
  beat: (again: () => void) => () => void;
  signal: AbortSignal;
  /** `signal`, ended after `ms` as well. */
  within: (signal: AbortSignal, ms: number) => AbortSignal;
  clock: () => number;
  /** Keep what the agent said about a failure on this machine. */
  keep: (error: string, detail: string) => void;
}

/** How a test ended here, for the runner's own record of the login: whether the provider took it, or null where that isn't known. */
export interface AgentTestOutcome { problem: string | null; accepted: boolean | null }

/** Tells the server of one test, one report at a time and in order. */
function reporter(context: AgentTestContext, stop: () => void): { tell(change: Partial<TestReport>): Promise<void>; end(change: Partial<TestReport>): Promise<void>; done: TestStep[] } {
  const done: TestStep[] = [];
  let current: TestReport = { done, state: 'running' };
  let sending: Promise<void> = Promise.resolve();
  let waiting = 0;
  const send = (): Promise<void> => {
    const report = { ...current, done: [...done] };
    waiting += 1;
    sending = sending.then(async () => { if (!await context.report(report)) stop(); }).finally(() => { waiting -= 1; });
    return sending;
  };
  const stopBeat = context.beat(() => { if (waiting === 0) void send(); });
  const tell = (change: Partial<TestReport>): Promise<void> => { current = { ...current, ...change }; return send(); };
  return { done, tell, end: (change) => { stopBeat(); return tell(change); } };
}

export async function runAgentTest(test: ClaimedTest, context: AgentTestContext): Promise<AgentTestOutcome> {
  const stopping = new AbortController();
  const signal = AbortSignal.any([context.signal, stopping.signal]);
  const reports = reporter(context, () => stopping.abort());
  let outcome: AgentTestOutcome;
  try {
    outcome = await steps(test, { ...context, signal }, reports);
  } catch (error) {
    const problem = workerFailedError('worker_error');
    context.keep(problem, error instanceof Error ? error.message : String(error));
    outcome = { problem, accepted: null };
  }
  await reports.end(outcome.problem === null ? { state: 'worked', approve: null } : { state: 'failed', approve: null, problem: outcome.problem });
  return outcome;
}

const stopped = (code: RunDiagnosticCode): string => harnessStoppedError('error', { code });

async function steps(test: ClaimedTest, context: AgentTestContext, reports: ReturnType<typeof reporter>): Promise<AgentTestOutcome> {
  await reports.tell({});
  const harness = harnessById(test.agent);
  const driver = driverFor(test.agent);
  if (harness === null || !offerable(harness)) return { problem: workerStartError('harness_not_offered', test.agent), accepted: null };
  if (driver === null) return { problem: workerStartError('no_driver', test.agent), accepted: null };
  const profile: ExecutionProfile = { tier: 'default', model: test.model, effort: test.effort, sources: { tier: 'task', model: 'configured' } };
  if (!profileSupported(profile, harness.profile)) return { problem: workerStartError('profile_unapplied'), accepted: null };
  const found = (await context.detect()).find(({ id }) => id === test.agent);
  if (found?.installed !== true) return { problem: workerStartError('harness_not_offered', test.agent), accepted: null };
  if (found.installationRefusal !== undefined) {
    const problem = stopped('launch_failed');
    context.keep(problem, found.installationRefusal);
    return { problem, accepted: null };
  }
  reports.done.push('agent');
  await reports.tell({});

  if (test.signIn) {
    const refused = await signIn(test, test.login, driver, found.version, context, reports);
    if (refused !== null) return { problem: stopped(refused), accepted: null };
    reports.done.push('login');
    await reports.tell({ approve: null });
  }
  const resolved = resolveLogin(harness, test.login, test.credentialEnv, context.logins);
  if (resolved === null) return { problem: stopped('login_missing'), accepted: null };
  const onTurn = await turnOn(resolved.turnOn, context);
  return onTurn(async () => {
    const outcome = await ask(test, harness, driver, profile, resolved, context);
    // The first start of some agents after their login was renewed elsewhere says it is missing once; a job starts again too.
    return harness.retryFirstLoginMissing === true && resolved.login?.source === 'machine' && runErrorDiagnostic(outcome.problem) === 'login_missing'
      ? await conclude(await ask(test, harness, driver, profile, resolved, context), reports) : await conclude(outcome, reports);
  });
}

/** Mark the steps an answer proves: a login the provider took stays done, and one it refused does not. */
async function conclude(outcome: AgentTestOutcome, reports: ReturnType<typeof reporter>): Promise<AgentTestOutcome> {
  if (outcome.accepted === true && !reports.done.includes('login')) { reports.done.push('login'); await reports.tell({}); }
  if (outcome.accepted === false && reports.done.includes('login')) reports.done.splice(reports.done.indexOf('login'), 1);
  if (outcome.problem === null) reports.done.push('job');
  return outcome;
}

async function turnOn(file: string | null, context: AgentTestContext): Promise<OnTurn> {
  if (file === null) return offTurn;
  const onTurn = await context.takeTurn(file, context.signal);
  if (onTurn === null) throw new Error('The test was stopped before its turn on the login.');
  return onTurn;
}

/** Make the login in the runner's folder for it, or answer why it was not made. A folder made for a sign-in that failed goes again. */
async function signIn(test: ClaimedTest, login: JobLogin, driver: Driver, version: string | undefined, context: AgentTestContext, reports: ReturnType<typeof reporter>): Promise<RunDiagnosticCode | null> {
  const { signIn: offer } = driver;
  if (login.kind !== 'runner-sign-in' || offer?.offered(version) !== true) return 'login_missing';
  const { folder, file, created } = context.logins.prepare(test.agent, login.id);
  let signedIn = false;
  const { scratchDir } = writeTestDir(context.runRoot, test.testId);
  try {
    const onTurn = await turnOn(file, context);
    return await onTurn(async () => {
      const result = await offer.run({ folder, cwd: scratchDir, signal: context.signal, within: context.within, clock: context.clock, approve: (approve) => { void reports.tell({ approve }); } });
      if (!result.ok) return result.code;
      context.logins.observed(test.agent, login.id, true);
      signedIn = context.logins.file(test.agent, login.id) !== null;
      return signedIn ? null : 'login_missing';
    });
  } finally {
    discardRunDir(scratchDir);
    if (created && !signedIn) context.logins.remove([login.id]);
  }
}

async function ask(test: ClaimedTest, harness: Harness, driver: Driver, profile: ExecutionProfile, { credentialEnv, login }: ResolvedLogin, context: AgentTestContext): Promise<AgentTestOutcome> {
  const { scratchDir, mcpConfigPath } = writeTestDir(context.runRoot, test.testId);
  const signal = context.within(context.signal, AGENT_TEST_TIMEOUT_SECONDS * 1000);
  const timedOut = (): boolean => signal.aborted && !context.signal.aborted;
  const said: string[] = [];
  let ended: Extract<RunEvent, { kind: 'ended' }> | null = null;
  try {
    const events = driver.run({ prompt: PROMPT, scratchDir, mcpConfigPath, mycoHome: context.mycoHome, credentialEnv, login, profile, serverToolsOnly: true }, signal)[Symbol.asyncIterator]();
    try {
      for (;;) {
        const step = await abortable(signal, () => events.next());
        if (step.done === true) break;
        if (step.value.kind === 'message' && step.value.role === 'assistant') said.push(step.value.text);
        if (step.value.kind === 'ended') ended = step.value;
      }
    } finally { await events.return?.(); }
  } catch (error) {
    if (!timedOut()) throw error;
  } finally { discardRunDir(scratchDir); }
  if (timedOut()) return { problem: budgetError(AGENT_TEST_TIMEOUT_SECONDS), accepted: null };
  if (ended === null) return { problem: HARNESS_NO_ENDING_ERROR, accepted: null };
  if (ended.stop === 'end_turn') {
    const right = [said.join(''), said.at(-1) ?? ''].some((text) => text.replace(/^[\s*`"']+|[\s*`"'.]+$/g, '') === ANSWER);
    if (right) return { problem: null, accepted: true };
    const problem = stopped('harness_error');
    context.keep(problem, said.join(''));
    return { problem, accepted: true };
  }
  const diagnostic = ended.stop === 'error' ? classifyDiagnostic(harness.id, ended) : undefined;
  const problem = harnessStoppedError(ended.stop, diagnostic);
  if (ended.detail !== null) context.keep(problem, ended.detail);
  const code = runErrorDiagnostic(problem);
  return { problem, accepted: code === 'login_missing' || code === 'invalid_key' ? false : AFTER_LOGIN.includes(code) ? true : null };
}
