/** A runner of its own on a temporary home, a stand-in Codex on its PATH, and a stand-in server that hands it work. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { FEATURES_HEADER } from '@goondocks/myco-shared/member-protocol';
import { WORKER_STEPS_FEATURE } from '@goondocks/myco-shared/worker-steps';
import { HARNESS_DETECTION_TTL_MS } from '@myco/runner/detect.js';
import { runWorker, type WorkerOptions } from '@myco/runner/loop.js';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';
import { profileWorkerServer } from './profile-worker-server.js';

/** Codex as a runner meets it: it notes what it was started with and which earlier starts still run, stays for `staysMs` whatever asks it to end, runs `runs`, answers as its login file says, and signs in as `sign-in.json` says. */
const PROGRAM = (root: string): string => `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const root = ${JSON.stringify(root)}, args = process.argv.slice(2), home = process.env.CODEX_HOME;
const say = (value) => fs.writeSync(1, JSON.stringify(value) + '\\n');
const plan = JSON.parse(fs.readFileSync(path.join(root, 'plan.json'), 'utf8'));
if (args[0] === '--version') { console.log('codex-cli ' + plan.version); process.exit(0); }
const read = (name) => { try { return fs.readFileSync(path.join(home, name), 'utf8'); } catch { return ''; } };
const login = read('auth.json'), starts = path.join(root, 'starts.jsonl');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const beside = fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').trim().split('\\n').map((line) => JSON.parse(line).pid).filter(alive) : [];
if (plan.staysMs) { process.on('SIGTERM', () => {}); setTimeout(() => {}, plan.staysMs); }
fs.appendFileSync(starts, JSON.stringify({ pid: process.pid, beside, command: args.includes('app-server') ? 'app-server' : 'exec', program: process.argv[1], home, login, config: read('config.toml'), args,
  inherited: ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_API_KEY'].filter((name) => process.env[name]) }) + '\\n');
if (args.includes('app-server')) {
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    if (JSON.parse(line).method === 'model/list' && !plan.staysMs) process.exit(1);
    if (JSON.parse(line).method !== 'account/login/start') return;
    process.stderr.write('raw-sign-in-output');
    say({ id: JSON.parse(line).id, result: { type: 'chatgptDeviceCode', loginId: 'one', userCode: 'ABCD-1234', verificationUrl: 'https://auth.openai.com/codex/device' } });
    if (plan.approved) fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: 'runner-own' }), { mode: 0o600 });
    say({ method: 'account/login/completed', params: { loginId: 'one', success: plan.approved, error: plan.approved ? null : 'raw-sign-in-output' } });
  });
} else {
  fs.readFileSync(0);
  if (login === '' || plan.refused) say({ type: 'turn.failed', error: { message: '401 Unauthorized' } });
  else {
    if (plan.runs) say({ type: 'item.completed', item: { id: 'c', type: 'command_execution', command: plan.runs, status: 'completed', exit_code: 0 } });
    say({ type: 'item.completed', item: { id: 'a', type: 'mcp_tool_call', server: 'myco', tool: 'myco_run', status: 'completed' } });
    say({ type: 'item.completed', item: { id: 'b', type: 'agent_message', text: plan.answer } });
    say({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
  }
}
`;

export interface Start { pid: number; beside: number[]; command: string; program: string; home: string; login: string; config: string; args: string[]; inherited: string[] }
type Body = Record<string, unknown>;

export function codexRunner(plan: { version?: string; answer?: string; refused?: boolean; approved?: boolean; staysMs?: number; runs?: string } = {}) {
  const root = realpathSync(removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-codex-runner-'))));
  const at = (...parts: string[]): string => join(root, ...parts);
  for (const folder of ['bin', 'installed', 'home/.codex', 'home/.myco', 'runner', 'locks']) mkdirSync(at(folder), { recursive: true });
  writeFileSync(at('installed', 'codex'), PROGRAM(root), { mode: 0o755 });
  symlinkSync(at('installed', 'codex'), at('bin', 'codex'));
  writeFileSync(at('home', '.codex', 'auth.json'), JSON.stringify({ tokens: 'the-person' }));
  writeFileSync(at('home', '.codex', 'config.toml'), 'model_provider = "the-persons-provider"\n');
  const setPlan = (next: typeof plan): void => writeFileSync(at('plan.json'), JSON.stringify({ version: '0.179.0', answer: '42', refused: false, approved: true, ...next }));
  setPlan(plan);
  const env = { HOME: at('home'), CODEX_HOME: at('home', '.codex'), MYCO_HOME: at('home', '.myco'), PATH: `${at('bin')}:/usr/bin:/bin`, CODEX_API_KEY: 'the-persons-key' };
  const lines: string[] = [];
  const claims: Body[] = [];
  const sent: { path: string; body: Body }[] = [];
  let now = 1_700_000_000_000;

  /** Do `work` as the runner's own process would: on its home, with its stand-in on the PATH. */
  async function asRunner<T>(work: () => Promise<T>): Promise<T> {
    const before = { ...process.env };
    Object.assign(process.env, env);
    try { return await work(); } finally {
      for (const name of Object.keys(env)) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
    }
  }

  /** Run the worker until every answer has been handed out and one more claim was made; an answer is held back, and the clock moved past a detection's life, until `when` allows it. */
  async function serve(answers: Body[], options: Partial<WorkerOptions> & { when?: (claim: Body) => boolean } = {}): Promise<void> {
    const { when = () => true, ...rest } = options;
    const stop = new AbortController();
    const queue = [...answers];
    await asRunner(() => runWorker({
      serverUrl: 'https://fixture.invalid', token: 'fixture', lockDir: at('locks'), runRoot: at('runner', 'runs'), loginRoot: at('runner', 'logins'), only: ['codex'], pollIdleMs: 1,
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]), log: (line) => { lines.push(line); }, listModels: async () => [], clock: () => now, wakeSettle: { baseMs: 0, maxMs: 0 },
      fetchImpl: profileWorkerServer((async (input: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        const body = JSON.parse(String(init?.body)) as Body;
        if (path !== '/worker/claim') { sent.push({ path, body }); return Response.json({ persisted: true, held: true, ended: true }); }
        claims.push(body);
        if (queue.length > 0 && !when(body)) { now += HARNESS_DETECTION_TTL_MS; return Response.json({ persisted: true, claimed: false, reason: 'no_work', pollAfterMs: 5 }); }
        const next = queue.shift();
        if (next === undefined) { stop.abort(); return Response.json({ persisted: true, claimed: false, reason: 'no_work' }); }
        return Response.json({ persisted: true, claimed: true, heartbeatMs: 10_000, ...next }, { headers: { [FEATURES_HEADER]: WORKER_STEPS_FEATURE } });
      }) as typeof fetch), ...rest,
    }));
  }

  return {
    at, env, lines, claims, setPlan, asRunner, serve, now: () => now,
    starts: (): Start[] => existsSync(at('starts.jsonl')) ? readFileSync(at('starts.jsonl'), 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line) as Start) : [],
    ends: (): Body[] => sent.filter(({ path }) => path === '/worker/end').map(({ body }) => body),
    /** How often this runner gave its job back. */
    handedBack: (): number => sent.filter(({ path }) => path === '/worker/hand-back').length,
    steps: (): Body[] => sent.filter(({ path }) => path === '/worker/steps').flatMap(({ body }) => body.steps as Body[]),
    reports: (testId: string): Body[] => sent.filter(({ path }) => path === `/worker/agent-tests/${testId}`).map(({ body }) => body),
    /** Put a sign-in of the runner's own in place, as an earlier sign-in would have. */
    hold(loginId: string): string {
      mkdirSync(at('runner', 'logins', 'codex', loginId), { recursive: true });
      writeFileSync(at('runner', 'logins', 'codex', loginId, 'auth.json'), JSON.stringify({ tokens: 'runner-own' }), { mode: 0o600 });
      return at('runner', 'logins', 'codex', loginId);
    },
  };
}

/** A claimed job, on `login` where one is named. */
export const job = (login?: unknown, credentialEnv: Record<string, string> = {}): Body => ({ run: {
  id: 'run_1', attemptId: 'attempt_1', projectId: 'proj_1', task: 'title-summary', instruction: 'do it', instructions: null, harness: 'codex', runToken: MYCO_TOKENS.run.format('t'.repeat(43)), credentialEnv, timeoutSeconds: 60,
  profile: { tier: 'default', model: 'gpt-6.2-sol', effort: 'medium', sources: { tier: 'task', model: 'configured' } }, ...(login === undefined ? {} : { login }),
} });

/** A claimed test of Codex with `login`. */
export const agentTest = (login: unknown, signIn = false): Body => ({ test: { testId: 'test_1', agent: 'codex', login, model: 'gpt-6.2-sol', effort: 'medium', signIn } });
