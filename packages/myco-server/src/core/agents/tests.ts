/**
 * Trying an agent with a login before anything is saved, and trying again one that stood down.
 *
 * A test is claimed ahead of other work by the runner it names, runs on exactly the login, model and limits a job has,
 * and ends in the same record a job's end does: what worked is proven, and what failed stands down. It belongs to no Project
 * and stores nothing in one.
 */
import type { PassedAgent } from '@goondocks/myco-shared/agent-work';
import { passedAgent } from '@goondocks/myco-shared/agent-work';
import { AGENT_TEST_CAPABILITY, DRAFT_LOGIN_MS, NAMED_LOGIN_CAPABILITY, RUNNER_SIGN_IN_CAPABILITY, TEST_STEPS, type AgentTest, type LoginKind, type StartTest, type TestJob, type TestReport, type TestStep } from '@goondocks/myco-shared/agents-list';
import { harnessName } from '@goondocks/myco-shared/execution-profile';
import { HARNESS_CREDENTIALS, credentialKind } from '@goondocks/myco-shared/harness-providers';
import { loginFailureOf } from '@goondocks/myco-shared/run-diagnostic';
import { agentMissing, credentialUnavailable, installationRefused, loginFailed, modelRefusedHere, profileUnsupported, testFailed, testLapsed } from '@goondocks/myco-shared/run-holds';
import { parseRunError, runErrorDiagnostic } from '@goondocks/myco-shared/run-text';
import { offersAgentInstalled } from '@goondocks/myco-shared/runner-fleet';
import { WORKER_LEASE_MS } from '../../constants.js';
import type { LoginVersion } from '../../db/agents/health.js';
import { readAgentLists } from '../../db/agents/lists.js';
import { draftLogin, readLogins, type DraftLogin, type LoginRecord } from '../../db/agents/logins.js';
import { askTest, cancelTest, keepDraft, nextTest, readTest, refuseTest, reportTest, takeTest, type TestRow } from '../../db/agents/tests.js';
import { commit, type Bound } from '../../db/index.js';
import type { ServerEnv } from '../adapters.js';
import { healthRunner, lastWorked, loginFitsAgent, machineLogin, recheckDue, runnerList, standingDown, type AgentLists, type ListEntry, type ListLogin, type TriedEntry } from './list.js';
import { entrySettlement } from '../entry-settlement.js';
import { resolveExecutionProfile } from '../execution-profile.js';
import { deploymentSecretStore, normalizeSecretValue } from '../secrets.js';
import { EXTRACTION_TASK } from '../task-catalogue.js';
import { readWorkerFleet, runnerContactWrite, type WorkerFleetRow } from '../worker-contacts.js';
import { claimLogin } from './claim-login.js';
import type { OfferedHarness } from '../worker-selection.js';

/** A pasted Claude token lasts a year from when it was made, which is no later than now. */
const TOKEN_LIFE_MS = 365 * 86_400_000;
/** A sign-in a person approves elsewhere may take as long as a draft lives before there is a login to keep. */
const SIGN_IN_DRAFT_MS = 2 * DRAFT_LOGIN_MS;
const APPROVAL_MAX_MS = 60 * 60_000;

export interface TestRefusal { refused: 'login_not_for_agent' | 'no_runner' | 'unknown_login' | 'malformed'; detail: string }
const refuse = (refused: TestRefusal['refused'], detail: string): TestRefusal => ({ refused, detail });

const placeOf = (row: Pick<TestRow, 'runnerName'>) => ({ runner: row.runnerName === '' ? 'The runner' : row.runnerName });
/** A test as an administrator reads it; one whose time ran out reads as failed before the sweep says so. */
export function presentTest(row: TestRow, now: number): AgentTest {
  const lapsed = (row.state === 'waiting' || row.state === 'running') && row.endsAt <= now;
  const problem: PassedAgent | null = lapsed ? passedAgent(testLapsed(row.agent, row.notReached === 1), placeOf(row)) : row.problem === null ? null : passedAgent(row.problem, placeOf(row));
  return { id: row.id, runnerId: row.runnerId, runnerName: row.runnerName, loginId: row.loginId, done: JSON.parse(row.done) as TestStep[], state: lapsed ? 'failed' : row.state,
    approve: lapsed || row.approve === null ? null : JSON.parse(row.approve) as AgentTest['approve'], problem };
}
export async function readAgentTest(env: Pick<ServerEnv, 'db'>, id: string, now: number): Promise<AgentTest | null> {
  const row = await readTest(env.db, id);
  return row === null ? null : presentTest(row, now);
}
/** End a test the person who asked for it left, so its runner is free for work; one that has ended stays as it ended. */
export async function cancelAgentTest(env: Pick<ServerEnv, 'db'>, id: string, now: number): Promise<AgentTest | null> {
  const row = await readTest(env.db, id);
  if (row === null) return null;
  await commit(env.db, cancelTest(id, testFailed(row.agent, 'cancelled'), now));
  return readAgentTest(env, id, now);
}

const carries = (row: WorkerFleetRow, capability: string): boolean => row.capabilities?.includes(capability) === true;
const offerOn = (row: WorkerFleetRow, agent: string): OfferedHarness | undefined => row.offers?.find(offer => offer.id === agent);

/** The runner a test runs on: the one named, or the first in contact that has the agent and can run a test. */
function testRunner(fleet: readonly WorkerFleetRow[], agent: string, signsIn: boolean, runnerId: string | undefined): WorkerFleetRow | TestRefusal {
  const named = runnerId === undefined ? fleet : fleet.filter(row => row.runner?.id === runnerId);
  if (runnerId !== undefined && named.length === 0) return refuse('no_runner', 'That runner is not registered here. Choose another runner');
  const needed = [AGENT_TEST_CAPABILITY, NAMED_LOGIN_CAPABILITY, ...(signsIn ? [RUNNER_SIGN_IN_CAPABILITY] : [])];
  const steps: [(row: WorkerFleetRow) => boolean, (name: string) => string][] = [
    [row => row.recent && row.eligible, name => `${name} is not in contact. Start it, then test again`],
    [row => row.runner?.state === 'enabled', name => `${name} is paused. Resume it, then test again`],
    [row => { const offer = offerOn(row, agent); return offer !== undefined && offersAgentInstalled(offer, agent); }, name => `${harnessName(agent)} is not installed on ${name}`],
    [row => needed.every(capability => carries(row, capability)), name => `Update this runner. The Myco on ${name} is too old to test ${signsIn ? 'a sign-in of its own' : 'a login'}`],
  ];
  let left: readonly WorkerFleetRow[] = named;
  for (const [able, words] of steps) {
    const next = left.filter(able);
    if (next.length === 0) return refuse('no_runner', words(left.length === 1 ? left[0]!.runner?.name ?? 'the runner' : 'any runner'));
    left = next;
  }
  return left[0]!;
}

/** The name a person gave a login, or null where it is no name. */
function loginName(name: string): string | null {
  const trimmed = name.trim();
  // eslint-disable-next-line no-control-regex
  return trimmed === '' || trimmed.length > 80 || /[\u0000-\u001f\u007f]/.test(trimmed) ? null : trimmed;
}

/** The login a test names. The machine's own sign-in is used before a list is chosen, and so before it is kept as a login. */
const testedLogin = async (env: Pick<ServerEnv, 'db'>, id: string, agent: string): Promise<LoginRecord | null> =>
  (await readLogins(env.db)).find(login => login.id === id) ?? (id === machineLogin(agent).id ? { ...machineLogin(agent), draftUntil: 0, removedAt: null } : null);

interface TestedLogin { login: ListLogin; stored: Bound[]; version: string; signIn: boolean }

/** The new login a test asks for: a value sealed at once under its own id, or a sign-in. */
async function newLogin(env: ServerEnv, agent: string, asked: { kind: LoginKind; name: string; value?: string }, by: string, now: number): Promise<TestedLogin | TestRefusal> {
  const name = loginName(asked.name);
  if (name === null) return refuse('malformed', 'A login needs a name of at most 80 characters');
  const { provider } = HARNESS_CREDENTIALS[agent]!;
  const sealed = asked.kind === 'token' || asked.kind === 'api-key';
  if (sealed !== (asked.value !== undefined)) return refuse('malformed', sealed ? 'A token or a key needs its value' : 'A sign-in carries no value');
  const id = asked.kind === 'machine-sign-in' ? machineLogin(agent).id : `lg_${crypto.randomUUID()}`;
  const draft: DraftLogin = { id, provider, kind: asked.kind, name, agent: sealed ? null : agent, sealedName: sealed ? `login:${id}` : null, endsAt: asked.kind === 'token' ? now + TOKEN_LIFE_MS : null };
  if (!loginFitsAgent(agent, draft)) return refuse('login_not_for_agent', `${harnessName(agent)} can’t use that kind of login`);
  if (!sealed) return { login: { ...draft, version: '' }, stored: [draftLogin(draft, now, by, now + SIGN_IN_DRAFT_MS)], version: '', signIn: asked.kind === 'runner-sign-in' };
  const checked = normalizeSecretValue(asked.value!);
  if (!checked.ok) return refuse('malformed', `That login can’t be stored: ${checked.reason}`);
  if ((credentialKind(checked.value) === 'subscription') !== (asked.kind === 'token')) return refuse('login_not_for_agent', asked.kind === 'token'
    ? 'That is not a subscription token. Paste one, or choose an API key' : 'That is a subscription token, not an API key. Choose the token instead');
  const seal = await deploymentSecretStore(env.db, env.wrappingKey).preparePut(draft.sealedName!, checked.value, by, now);
  return { login: { ...draft, version: null }, stored: [draftLogin(draft, now, by, now + DRAFT_LOGIN_MS), seal.write], version: seal.version, signIn: false };
}

/** The profile a test runs with: the agent's normal work, on the models chosen for it. */
function testProfile(agent: string, offer: OfferedHarness | undefined, lists: AgentLists, entry: ListEntry | undefined) {
  return resolveExecutionProfile(EXTRACTION_TASK, agent, offer?.profile, new Map(), entry ?? { models: {}, efforts: {}, ...lists.saved.get(agent) });
}

/** Ask one runner to try an agent with a login. A new value is sealed at once, as a draft no work can use. */
export async function startAgentTest(env: ServerEnv, { agent, login: asked, runnerId }: StartTest, by: string, now: number): Promise<AgentTest | TestRefusal> {
  if (!Object.hasOwn(HARNESS_CREDENTIALS, agent)) return refuse('malformed', 'Unknown agent');
  const [fleet, lists] = await Promise.all([readWorkerFleet(env.db, { kind: 'unrestricted' }, now), readAgentLists(env.db, now)]);
  const known = 'id' in asked ? await testedLogin(env, asked.id, agent) : null;
  if ('id' in asked && known === null) return refuse('unknown_login', 'That login is no longer here. Read the list again');
  if (known !== null && !loginFitsAgent(agent, known)) return refuse('login_not_for_agent', `${harnessName(agent)} can’t use that login`);
  const kind = known === null ? (asked as { kind: LoginKind }).kind : known.kind;
  const row = testRunner(fleet, agent, kind === 'runner-sign-in', runnerId);
  if ('refused' in row) return row;
  const runner = row.runner!.id;
  const list = runnerList(lists, runner, row.offers ?? [], now);
  const entries = [...list.entries, ...lists.entries, ...[...lists.own.values()].flat()].filter(entry => entry.agent === agent);
  const tested: TestedLogin | TestRefusal = known === null ? await newLogin(env, agent, asked as Exclude<StartTest['login'], { id: string }>, by, now)
    : known.version === null ? refuse('unknown_login', 'That login has no value this server can open. Give it a new one')
    // A sign-in the runner holds is made again where it ended, or never worked there.
    : { login: known, stored: known.draftUntil === null && known.removedAt === null ? [] : [draftLogin({ ...known, kind: known.kind ?? 'api-key' }, now, by, now + DRAFT_LOGIN_MS)], version: known.version,
      signIn: known.kind === 'runner-sign-in' && (standingDown(list, known) !== null || lastWorked(list, { agent, login: known }) === null) };
  if ('refused' in tested) return tested;
  const profile = testProfile(agent, offerOn(row, agent), lists, entries.find(entry => entry.login.id === tested.login.id) ?? entries[0]);
  if (!('profile' in profile)) return refuse('no_runner', passedAgent(profile.reason, { runner: row.runner!.name }).words.replace(/\.$/, ''));
  const id = `at_${crypto.randomUUID()}`;
  await commit(env.db, ...tested.stored, askTest({ id, runner, agent, login: tested.login.id, version: tested.version, model: profile.profile.model, effort: profile.profile.effort, signIn: tested.signIn, by }, now));
  return (await readAgentTest(env, id, now))!;
}

const loginVersion = (login: Pick<ListLogin, 'id' | 'sealedName'>, runner: string, version: string): LoginVersion => ({ login: login.id, runner: healthRunner(login, runner), version, sealedName: login.sealedName });

export interface ClaimedTest { test: TestJob; credentialEnv: Record<string, string> }
/** The oldest test waiting for this runner, with the login it names opened for it alone; null where none waits. */
export async function claimTest(env: ServerEnv, { runnerId, harnesses, capabilities, now }: { runnerId: string; harnesses: readonly OfferedHarness[]; capabilities: readonly string[]; now: number }): Promise<ClaimedTest | null> {
  if (!capabilities.includes(AGENT_TEST_CAPABILITY)) return null;
  const row = await nextTest(env.db, runnerId, now);
  if (row === null) return null;
  const login = await testedLogin(env, row.loginId, row.agent);
  const opened = login === null ? null : await claimLogin(env)({ id: '', agent: row.agent, login, models: {}, efforts: {} });
  const usable = login !== null && opened !== null && 'login' in opened && opened.login.version === row.version;
  if (!usable || !await takeTest(env.db, row.id, { runner: runnerId, login: loginVersion(login, runnerId, row.version), now, endsAt: now + WORKER_LEASE_MS, agentVersion: harnesses.find(offer => offer.id === row.agent)?.version ?? null })) {
    await commit(env.db, refuseTest(row.id, credentialUnavailable(row.agent), !usable, now));
    return null;
  }
  return { credentialEnv: opened.login.credentialEnv,
    test: { testId: row.id, agent: row.agent, login: { id: login.id, kind: opened.login.kind }, model: row.model, effort: row.effort, signIn: row.signIn === 1 } };
}

/**
 * Ask for the recheck a waiting job can't be: each job tries an entry once, so where every job waiting for this runner
 * has already failed on an entry, a test finds out whether its login works again. True where one was asked for.
 */
export async function askForRecheck(env: ServerEnv, { runnerId, harnesses, capabilities, now }: Parameters<typeof claimTest>[1], tried: readonly TriedEntry[]): Promise<boolean> {
  if (!capabilities.includes(AGENT_TEST_CAPABILITY) || !capabilities.includes(NAMED_LOGIN_CAPABILITY) || tried.length === 0) return false;
  const lists = await readAgentLists(env.db, now, runnerId);
  const list = runnerList(lists, runnerId, harnesses, now, true);
  for (const entry of list.entries) {
    const failing = standingDown(list, entry.login);
    if (failing === null || !recheckDue(failing, now) || !tried.some(row => row.entry === entry.id)) continue;
    const profile = testProfile(entry.agent, harnesses.find(offer => offer.id === entry.agent), lists, entry);
    if (!('profile' in profile)) continue;
    await commit(env.db, askTest({ id: `at_${crypto.randomUUID()}`, runner: runnerId, agent: entry.agent, login: entry.login.id, version: failing.version,
      model: profile.profile.model, effort: profile.profile.effort, signIn: false, by: 'myco' }, now));
    return true;
  }
  return false;
}

/** A report as it may be kept: steps in order, a page to approve only while a sign-in runs, and a coded reason in place of any words. */
export function readTestReport(body: Record<string, unknown>): TestReport | null {
  const { done, state, approve, problem } = body;
  if (!Array.isArray(done) || done.length > TEST_STEPS.length || !done.every((step, index) => TEST_STEPS[index] === step)) return null;
  if (state !== 'running' && state !== 'worked' && state !== 'failed') return null;
  if (state === 'worked' && done.length !== TEST_STEPS.length) return null;
  const asked = approve === undefined || approve === null ? null : approval(approve);
  if (asked === undefined) return null;
  return { done: done as TestStep[], state, approve: asked, ...(typeof problem === 'string' ? { problem: problem.slice(0, 500) } : {}) };
}
function approval(value: unknown): AgentTest['approve'] | undefined {
  const { url, code, endsAt } = Object(value) as Record<string, unknown>;
  if (typeof url !== 'string' || url.length > 500 || typeof code !== 'string' || !/^[A-Za-z0-9-]{1,32}$/.test(code) || typeof endsAt !== 'number' || !Number.isSafeInteger(endsAt)) return undefined;
  try { return new URL(url).protocol === 'https:' ? { url, code, endsAt } : undefined; } catch { return undefined; }
}

/** The coded reason a failed test is kept with. */
function testProblem(row: TestRow, kind: LoginKind | null, sealed: boolean, reported: string | undefined): { problem: string; failure: ReturnType<typeof loginFailureOf>; modelRefused: boolean } {
  const code = runErrorDiagnostic(reported ?? null);
  const failure = loginFailureOf(code, sealed);
  const modelRefused = code === 'model_refused';
  const problem = failure !== null ? loginFailed(row.agent, kind, failure) : modelRefused ? modelRefusedHere(row.agent, row.model) : code === 'profile_unapplied' ? profileUnsupported(row.agent)
    : code === 'launch_failed' ? installationRefused(row.agent) : code === 'timed_out' || /outlived its budget/.test(reported ?? '') ? testFailed(row.agent, 'timed_out')
    : /\(harness_not_offered/.test(reported ?? '') ? agentMissing(row.agent) : testFailed(row.agent, parseRunError(reported ?? '')?.code === 'worker_error' ? 'not_run' : 'wrong_answer');
  return { problem, failure, modelRefused };
}

/** Take one report of a test from the runner that claimed it. False tells any other caller, and a late one, that it is not theirs. */
export async function reportAgentTest(env: Pick<ServerEnv, 'db'>, runnerId: string, testId: string, report: TestReport, now: number): Promise<{ held: boolean }> {
  const row = await readTest(env.db, testId);
  if (row === null || row.runnerId !== runnerId || row.state !== 'running') return { held: false };
  const login = await testedLogin(env, row.loginId, row.agent);
  const approve = report.state === 'running' && row.signIn === 1 && report.approve != null && report.approve.endsAt <= now + APPROVAL_MAX_MS ? JSON.stringify(report.approve) : null;
  const running = report.state === 'running';
  const failed = report.state === 'failed' ? testProblem(row, login?.kind ?? null, login?.sealedName != null, report.problem) : null;
  const settled: Bound[] = running || login === null ? [] : [
    ...entrySettlement({ holder: testId, agent: row.agent, login: loginVersion(login, runnerId, row.version), runner: runnerId, agentVersion: row.agentVersion }, { model: row.model, effort: row.effort },
      { worked: failed === null, failure: failed?.failure ?? null, modelRefused: failed?.modelRefused ?? false })(now),
    ...(failed === null ? [keepDraft(login.id, now)] : []),
  ];
  // A login the provider never took was never charged.
  return { held: await reportTest(env.db, testId, runnerId, { done: report.done, state: report.state, approve, problem: failed?.problem ?? null,
    endsAt: now + WORKER_LEASE_MS, costUsd: !running && !report.done.includes('login') ? 0 : null }, now,
    // A runner does nothing else while it tests, so an accepted report is its contact.
    [runnerContactWrite({ runnerId, now }), ...settled]) };
}
