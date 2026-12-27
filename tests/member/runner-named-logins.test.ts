import { describe, expect, it, spyOn } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { AGENT_TEST_CAPABILITY, NAMED_LOGIN_CAPABILITY, RUNNER_SIGN_IN_CAPABILITY } from '@goondocks/myco-shared/agents-list';
import { MAX_WORKER_RUN_SECONDS } from '@goondocks/myco-shared/harness-health';
import { diagnosticLogPath } from '@myco/runner/diagnostic-log.js';
import { endLeftAgents, groupAlive, spawnOwnedGroup } from '@myco/runner/process-group.js';
import * as births from '@myco/utils/process-birth.js';
import { codexDriver } from '@myco/runner/drivers/codex.js';
import { driverFor } from '@myco/runner/drivers/registry.js';
import { launchEnvironment } from '@myco/runner/drivers/stream.js';
import { listHarnessModels } from '@myco/runner/models.js';
import { allocateRunDirectory, beginRunProcess, RUN_DIRECTORY_MANIFEST } from '@myco/runner/run-directory.js';
import { runnerLogins } from '@myco/runner/runner-logins.js';
import { signInTurns } from '@myco/runner/sign-in-turns.js';
import { sleep } from '@myco/utils/sleep.js';
import { agentTest, codexRunner, job, type Start } from '../helpers/codex-stand-in.js';
import { processAlive } from '../support/process-alive.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from '../support/fenced-fs.mjs';

const { bootIdentity, processBirth } = births;
const OWN = { id: 'login_own', kind: 'runner-sign-in' };
const MACHINE = { id: 'login_machine', kind: 'machine-sign-in' };
const SIGNED_OUT = 'the harness stopped: error (login_missing)';
const PERSON = '{"tokens":"the-person"}';

describe('the login a job names', () => {
  it('is the runner\'s own sign-in, with nothing of the person\'s beside it', async () => {
    const runner = codexRunner();
    const folder = runner.hold('login_own');
    await runner.serve([job(OWN)]);
    const [start] = runner.starts();
    expect(start).toMatchObject({ login: '{"tokens":"runner-own"}', inherited: [] });
    expect(start!.config).toContain('cli_auth_credentials_store = "file"');
    expect(start!.config).not.toContain('the-persons-provider');
    expect(runner.ends()).toMatchObject([{ status: 'completed' }]);
    expect(readFileSync(join(folder, 'auth.json'), 'utf8')).toBe('{"tokens":"runner-own"}');
  });

  it('is the sealed key it came with, which its step log does not name, or the machine\'s sign-in', async () => {
    const runner = codexRunner({ runs: 'cat notes/sealed' });
    await runner.serve([job({ id: 'login_key', kind: 'api-key' }, { OPENAI_API_KEY: 'sealed' }), job(MACHINE)]);
    expect(runner.starts().map(({ login, inherited }) => ({ login: JSON.parse(login), inherited }))).toEqual([
      { login: { OPENAI_API_KEY: 'sealed' }, inherited: ['OPENAI_API_KEY'] }, { login: JSON.parse(PERSON), inherited: ['CODEX_API_KEY'] },
    ]);
    expect(runner.steps().filter(({ kind }) => kind === 'command').map(({ target }) => target)).toEqual(['cat …', 'cat notes/sealed']);
  });

  it('never falls to the person\'s where it can\'t be used', async () => {
    const runner = codexRunner();
    await runner.serve([OWN, { id: 'login_key', kind: 'api-key' }, { id: 'login_new', kind: 'a-later-kind' }].map((login) => job(login)));
    expect(runner.starts()).toEqual([]);
    expect(runner.ends().map(({ status, error }) => ({ status, error }))).toEqual(Array(3).fill({ status: 'failed', error: SIGNED_OUT }));
    expect((runner.claims.at(-1)!.harnesses as { authenticated: boolean }[])[0]!.authenticated).toBe(true);
  });

  it('is the machine\'s where an older server names none, and its folders stay', async () => {
    const runner = codexRunner();
    const folder = runner.hold('login_own');
    await runner.serve([job()]);
    expect(runner.starts()[0]).toMatchObject({ login: PERSON, inherited: ['CODEX_API_KEY'] });
    expect(runner.ends()).toMatchObject([{ status: 'completed' }]);
    expect(existsSync(folder)).toBe(true);
  });
});

/** What each agent could sign in with besides the login a job names: variables, and the person's files under their home. */
const PERSONS = {
  codex: { key: 'OPENAI_API_KEY', homes: ['CODEX_HOME'], variables: ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_ORGANIZATION', 'OPENAI_PROJECT', 'OPENAI_BASE_URL', 'OPENAI_IDENTITY_TOKEN_FILE'],
    files: { '.codex/config.toml': 'model_provider = "mine"\n[model_providers.mine]\nname = "mine"\nbase_url = "https://the-person.invalid"\nhttp_headers = { Authorization = "the-person" }\n' } },
  'claude-code': { key: 'ANTHROPIC_API_KEY', homes: [], files: {}, variables: ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_PROFILE',
    'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_IDENTITY_TOKEN_FILE', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'ANTHROPIC_FOUNDRY_API_KEY', 'AWS_BEARER_TOKEN_BEDROCK'] },
  opencode: { key: 'ANTHROPIC_API_KEY', homes: ['XDG_DATA_HOME', 'XDG_CONFIG_HOME'], variables: ['OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'OPENCODE_AUTH_CONTENT', 'OPENCODE_CONFIG'],
    files: { '.local/share/opencode/auth.json': '{"anthropic":{"type":"api","key":"the-person"}}', '.config/opencode/opencode.json': '{"provider":{"anthropic":{"options":{"baseURL":"https://the-person.invalid"}}}}' } },
} as const;

for (const [agent, { key, homes, variables, files }] of Object.entries(PERSONS)) it(`starts ${agent} with the stored login a job names and no other`, async () => {
  const runner = codexRunner();
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(runner.at('home', name)), { recursive: true });
    writeFileSync(runner.at('home', name), text);
  }
  const scratchDir = runner.at('runner', 'runs');
  mkdirSync(scratchDir);
  const persons = [key, ...variables], before = persons.map((name) => process.env[name]);
  try {
    for (const name of persons) process.env[name] = 'the-person';
    await runner.asRunner(async () => {
      const launch = driverFor(agent)!.launch({ scratchDir, credentialEnv: { [key]: 'the-job' }, login: { source: 'stored' } });
      const env = launchEnvironment(launch.env, launch.omitInherited);
      expect(env[key]).toBe('the-job');
      expect(persons.filter((name) => env[name]?.includes('the-person'))).toEqual([]);
      for (const home of homes) expect(env[home]).toStartWith(scratchDir);
      for (const entry of readdirSync(scratchDir, { recursive: true, withFileTypes: true })) if (entry.isFile()) expect(readFileSync(join(entry.parentPath, entry.name), 'utf8')).not.toContain('the-person');
      // A folder above the run's own can hold settings too, so OpenCode reads none there, and is told where the key goes and where the run's rules are.
      if (agent === 'opencode') expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toMatchObject({ enabled_providers: ['anthropic'], instructions: [join(scratchDir, 'AGENTS.md')], provider: { anthropic: { options: { baseURL: 'https://api.anthropic.com/v1' } } } });
    });
  } finally { for (const [index, name] of persons.entries()) if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index]; }
});

it('waits its turn on a sign-in another process holds, and goes on when that process is killed', async () => {
  const runner = codexRunner();
  const locks = runner.at('locks', 'sign-ins');
  const login = runner.at('home', '.codex', 'auth.json');
  writeFileSync(runner.at('holder.ts'), `import { signInTurns } from ${JSON.stringify(resolve('packages/myco/src/runner/sign-in-turns.ts'))};
await signInTurns(${JSON.stringify(locks)}, () => {})(${JSON.stringify(login)}, new AbortController().signal);
console.log('held'); setInterval(() => {}, 1000);`);
  const holder = spawn(process.execPath, ['--no-env-file', runner.at('holder.ts')], { stdio: ['ignore', 'pipe', 'inherit'] });
  const gone = once(holder, 'close');
  try {
    await once(holder.stdout, 'data');
    const listing = new AbortController();
    const listed = await runner.asRunner(() => listHarnessModels('codex', runner.at('runner', 'runs'), listing.signal, Date.now, (file, signal) => signInTurns(locks, () => {})(file, signal, () => listing.abort())));
    expect(listed).toMatchObject({ ok: false });
    let startsWhileHeld = -1;
    await runner.serve([job(MACHINE)], { log: (line) => { if (line.includes('waits for its turn')) { startsWhileHeld = runner.starts().length; holder.kill('SIGKILL'); } } });
    expect(startsWhileHeld).toBe(0);
    expect(runner.ends()).toMatchObject([{ status: 'completed' }]);
  } finally { holder.kill('SIGKILL'); await gone; }
});

describe('a runner killed while its agent runs', () => {
  /** An agent on the machine's sign-in, left running by a runner that was killed once it was started or, `early`, before its number was kept. */
  async function leftover(staysMs: number, early = false) {
    const runner = codexRunner({ staysMs });
    writeFileSync(runner.at('killed.ts'), `import { listHarnessModels } from ${JSON.stringify(resolve('packages/myco/src/runner/models.ts'))};
import { signInTurns } from ${JSON.stringify(resolve('packages/myco/src/runner/sign-in-turns.ts'))};
${early ? "AbortSignal.prototype.addEventListener = () => process.kill(process.pid, 'SIGKILL');" : ''}
await listHarnessModels('codex', ${JSON.stringify(runner.at('runner', 'runs'))}, new AbortController().signal, Date.now, signInTurns(${JSON.stringify(runner.at('locks', 'sign-ins'))}, () => {}));`);
    const killed = spawn(process.execPath, ['--no-env-file', runner.at('killed.ts')], { env: { ...process.env, ...runner.env }, stdio: 'inherit' });
    const gone = once(killed, 'close');
    // The agent can run before the runner has kept its number: a kill in between is the `early` case.
    const locks = runner.at('locks', 'sign-ins');
    const kept = () => readdirSync(locks).some((name) => name.endsWith('.agents') && readFileSync(join(locks, name), 'utf8').includes(`"pid":${runner.starts()[0]!.pid}`));
    while (runner.starts().length === 0 || !(early || kept())) await sleep(20);
    killed.kill('SIGKILL');
    await gone;
    const [{ pid }] = runner.starts() as [Start];
    expect(processAlive(pid)).toBe(true);
    runner.setPlan({});
    return { runner, pid };
  }

  for (const [when, staysMs, early] of [['ends that agent before another starts', 60_000, false], ['waits for that agent where the kill came before its number was kept', 4_000, true]] as const) it(when, async () => {
    const { runner, pid } = await leftover(staysMs, early);
    try {
      await runner.serve([job(MACHINE)]);
      expect(runner.starts().at(-1)).toMatchObject({ command: 'exec', beside: [] });
      expect(runner.ends()).toMatchObject([{ status: 'completed' }]);
    } finally { if (processAlive(pid)) process.kill(pid, 'SIGKILL'); }
  }, 30_000);

  it('sets aside an agent whose number was never kept, though it still runs', async () => {
    const { runner, pid } = await leftover(60_000, true), locks = runner.at('locks', 'sign-ins');
    try {
      const record = join(locks, readdirSync(locks).find((name) => name.endsWith('.agents'))!);
      writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')) as object, at: os.uptime() - MAX_WORKER_RUN_SECONDS - 1 }));
      await runner.serve([job(MACHINE)]);
      expect(runner.ends()).toMatchObject([{ status: 'completed' }]);
      expect(processAlive(pid)).toBe(true);
    } finally { if (processAlive(pid)) process.kill(pid, 'SIGKILL'); }
  }, 30_000);

  /** A runner whose last one left `agents` on the machine's sign-in, the latest started `ago` seconds ago. */
  async function recorded(agents: unknown, ago = 0) {
    const runner = codexRunner(), locks = runner.at('locks', 'sign-ins'), login = runner.at('home', '.codex', 'auth.json');
    await runner.serve([job(MACHINE)]);
    const record = join(locks, readdirSync(locks).find((name) => name.endsWith('.lock'))!.replace('.lock', '.agents'));
    writeFileSync(record, typeof agents === 'string' ? agents : JSON.stringify({ boot: bootIdentity(), at: os.uptime() - ago, starting: false, agents }));
    return { runner, record, turn: () => signInTurns(locks, (line) => runner.lines.push(line))(login, new AbortController().signal) };
  }
  /** Do `work` with every wait on the clock twenty times as fast. */
  async function hurried<T>(work: () => Promise<T>): Promise<T> {
    const now = performance.now.bind(performance), began = now(), clock = spyOn(performance, 'now').mockImplementation(() => began + (now() - began) * 20);
    try { return await work(); } finally { clock.mockRestore(); }
  }
  /** Do `work` beside a process group that `script` leads, once it has said it is ready. */
  async function beside(script: string, work: (pid: number) => Promise<void>) {
    const leader = spawn('/bin/sh', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    await once(leader.stdout, 'data');
    try { await work(leader.pid!); } finally { if (groupAlive(leader.pid!)) process.kill(-leader.pid!, 'SIGKILL'); }
  }
  const STAYS = 'echo up; exec sleep 60', LEAVES_A_HELPER = '(trap "" TERM; echo up; exec sleep 60) &', ENDS_BEFORE_ITS_HELPER = `${LEAVES_A_HELPER} wait`;

  it('leaves another process that was given that agent\'s number alone', () => beside(STAYS, async (pid) => {
    const { runner } = await recorded([{ pid, born: 'before' }]);
    await runner.serve([job(MACHINE)]);
    expect(runner.ends()).toMatchObject([{ status: 'completed' }, { status: 'completed' }]);
    expect(groupAlive(pid)).toBe(true);
  }), 30_000);

  for (const [what, before, now, uptime] of [['another boot', 'before', 'now', 0], ['a later uptime, where boots have no name', '', '', 1_000]] as const) it(`leaves a process alone that matches a record from ${what}`, () => beside(STAYS, async (pid) => {
    const { record, turn } = await recorded([]), boot = spyOn(births, 'bootIdentity').mockReturnValue(now);
    writeFileSync(record, JSON.stringify({ boot: before, at: os.uptime() + uptime, starting: false, agents: [{ pid, born: processBirth(pid) }] }));
    try { expect(await turn()).toBeFunction(); } finally { boot.mockRestore(); }
    expect(groupAlive(pid)).toBe(true);
  }), 30_000);

  it('gives a job back that waits for its turn when its machine is to update, and starts nothing', async () => {
    const { runner, turn } = await recorded([]), starts = runner.starts().length;
    let waiting = false;
    const done = await turn();
    await done!(() => runner.serve([{ ...job(MACHINE), heartbeatMs: 20 }], { log: (line) => { waiting ||= line.includes('waits for its turn'); }, onLeaseRenewed: async () => waiting ? 'stop' : undefined }));
    expect({ handedBack: runner.handedBack(), started: runner.starts().length - starts, ended: runner.ends().length }).toEqual({ handedBack: 1, started: 0, ended: 1 });
  }, 30_000);

  for (const [what, fields, named] of [
    ['has the number of an agent it started', { births: ['before'] }, false],
    ['matches what it recorded before the machine started again', { started: { boot: 'before', at: 0 } }, false],
    ['matches a record that names no boot', { started: undefined }, true],
    ['has the number of an agent whose birth was not read', { births: [null] }, true],
  ] as const) it(`signals nothing, once a runner is stopped, that only ${what}${named ? ', and names it' : ''}`, () => beside(STAYS, async (pid) => {
    const root = codexRunner().at('runner', 'runs'), gone = 2 ** 22 + 1;
    const run = allocateRunDirectory(root, { purpose: 'attempt', runId: 'run_1', projectId: 'proj_1', serverUrl: 'https://fixture.invalid' }), record = join(run, RUN_DIRECTORY_MANIFEST);
    beginRunProcess(run)!.started(pid);
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')) as object, pid: gone, ...fields }));
    expect(await hurried(() => endLeftAgents(root, gone))).toEqual(named ? [pid] : []);
    expect(groupAlive(pid)).toBe(true);
  }), 30_000);

  it('ends a helper of that agent that outlives it', () => beside(ENDS_BEFORE_ITS_HELPER, async (pid) => {
    const { turn } = await recorded([{ pid, born: processBirth(pid) }]);
    await hurried(turn);
    expect(groupAlive(pid)).toBe(false);
  }), 30_000);

  for (const [what, script] of [['an agent it can\'t prove', STAYS], ['a helper whose agent has ended', LEAVES_A_HELPER]] as const) it(`fails a job on ${what} with a reason, and sets it aside after the longest a job may run`, () => beside(script, async (pid) => {
    const { runner, record } = await recorded([{ pid, born: null }]), diagnosticRoot = runner.at('diagnostics');
    await hurried(() => runner.serve([job(MACHINE)], { diagnosticRoot }));
    expect(runner.ends().at(-1)).toMatchObject({ status: 'failed', error: 'the worker could not start the run (login_in_use)' });
    for (const said of [runner.lines.join('\n'), readFileSync(diagnosticLogPath(diagnosticRoot), 'utf8')]) expect(said).toContain(`process group ${pid}`);
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')) as object, at: os.uptime() - MAX_WORKER_RUN_SECONDS - 1 }));
    await runner.serve([job(MACHINE)]);
    expect(runner.ends().at(-1)).toMatchObject({ status: 'completed' });
    expect(runner.lines.filter((line) => line.includes('is used again') && line.includes(`process group ${pid}`))).toHaveLength(1);
    expect(groupAlive(pid)).toBe(true);
  }), 30_000);

  it('signals no process it can no longer prove is that agent', () => beside('trap "" TERM; echo up; while :; do sleep 1; done', async (pid) => {
    const { turn } = await recorded([{ pid, born: processBirth(pid) }]);
    let looks = 0;
    const real = births.processBirth, birth = spyOn(births, 'processBirth').mockImplementation((asked) => asked !== pid || (looks += 1) <= 2 ? real(asked) : null);
    try { await expect(hurried(turn)).rejects.toThrow(`process group ${pid}`); } finally { birth.mockRestore(); }
    expect(processAlive(pid)).toBe(true);
  }), 30_000);

  it('uses a sign-in again though its record is damaged', async () => {
    const { runner, record } = await recorded('{"boot"');
    for (const damage of ['{"boot"', 'null', JSON.stringify({ boot: bootIdentity(), at: os.uptime(), starting: false, agents: [{ pid: -1, born: null }] })]) {
      writeFileSync(record, damage);
      await runner.serve([job(MACHINE)]);
      expect(runner.ends().at(-1)).toMatchObject({ status: 'completed' });
    }
    expect(runner.lines.filter((line) => line.includes('damaged'))).toHaveLength(3);
  }, 30_000);

  it('starts an agent once its record can be written again, and keeps what a job did where it can\'t be', async () => {
    const { record, turn } = await recorded([]);
    const start = () => spawnOwnedGroup('/bin/sh', ['-c', 'exit 0'], { stdio: 'ignore' }, new AbortController().signal);
    const blocked = join(record, 'in the way');
    rmSync(record);
    expect(await (await turn())!(async () => {
      mkdirSync(blocked, { recursive: true });
      expect(start).toThrow();
      rmSync(record, { recursive: true });
      const agent = start();
      agent.assertStarted();
      expect(await agent.exit).toBe(0);
      rmSync(record);
      mkdirSync(blocked, { recursive: true });
      return 'done';
    })).toBe('done');
  });
});

describe('a claimed test', () => {
  it('runs as a job does and says each step', async () => {
    const runner = codexRunner();
    await runner.serve([agentTest(MACHINE)]);
    expect(runner.reports('test_1')).toEqual([
      { done: [], state: 'running' }, { done: ['agent'], state: 'running' }, { done: ['agent', 'login'], state: 'running' },
      { done: ['agent', 'login', 'job'], state: 'worked', approve: null },
    ]);
    const [start] = runner.starts();
    expect(start).toMatchObject({ login: PERSON, program: runner.at('installed', 'codex') });
    expect(start!.config).toContain('model = "gpt-6.2-sol"');
    expect(start!.config).toContain('approval_policy = "never"');
    expect(start!.config).not.toContain('fixture.invalid');
    expect(runner.claims[0]!.capabilities).toEqual(expect.arrayContaining([NAMED_LOGIN_CAPABILITY, AGENT_TEST_CAPABILITY]));
  });

  it('that works brings back a machine sign-in a job found ended', async () => {
    const runner = codexRunner({ refused: true });
    const offered = (claim: Record<string, unknown>): boolean => (claim.harnesses as { authenticated: boolean }[])[0]!.authenticated;
    await runner.serve([job(MACHINE), agentTest(MACHINE)], { when: (claim) => {
      if (runner.ends().length === 0) return true;
      runner.setPlan({});
      return !offered(claim);
    } });
    expect(offered(runner.claims.at(-1)!)).toBe(true);
  });

  it('fails at the step that failed, with a job\'s coded reason', async () => {
    const refused = codexRunner({ refused: true });
    await refused.serve([agentTest(MACHINE)]);
    expect(refused.reports('test_1').at(-1)).toEqual({ done: ['agent'], state: 'failed', approve: null, problem: SIGNED_OUT });
    const wrong = codexRunner({ answer: '142' });
    await wrong.serve([agentTest(MACHINE)], { diagnosticRoot: wrong.at('diagnostics') });
    expect(readFileSync(wrong.at('diagnostics', 'diagnostics.log'), 'utf8')).toContain('"detail":"142"');
    expect(wrong.reports('test_1').at(-1)).toMatchObject({ done: ['agent', 'login'], state: 'failed', problem: 'the harness stopped: error (harness_error)' });
    const absent = codexRunner();
    await absent.serve([{ test: { ...(agentTest(MACHINE).test as object), agent: 'claude-code' } }]);
    expect(absent.reports('test_1').at(-1)).toMatchObject({ done: [], state: 'failed', problem: 'the worker could not start the run (harness_not_offered: claude-code)' });
  });
});

describe('a sign-in of the runner\'s own', () => {
  const canSignIn = (claim: Record<string, unknown>): boolean => (claim.capabilities as string[]).includes(RUNNER_SIGN_IN_CAPABILITY);

  it('says what to approve, keeps the login in its folder alone, and tests it', async () => {
    const runner = codexRunner();
    await runner.serve([agentTest(OWN, true)], { when: canSignIn });
    // Said from the first check-in, before any program's version is read.
    expect(canSignIn(runner.claims[0]!)).toBe(true);
    const reports = runner.reports('test_1');
    expect(reports.find(({ approve }) => approve)).toEqual({ done: ['agent'], state: 'running', approve: { url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234', endsAt: runner.now() + 15 * 60_000 } });
    expect(reports.at(-1)).toEqual({ done: ['agent', 'login', 'job'], state: 'worked', approve: null });
    const folder = runner.at('runner', 'logins', 'codex', 'login_own');
    expect(runner.starts()).toMatchObject([
      { command: 'app-server', home: folder, program: runner.at('installed', 'codex'), inherited: [], args: ['-c', 'cli_auth_credentials_store="file"', 'app-server'] },
      { command: 'exec', login: '{"tokens":"runner-own"}' },
    ]);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(readFileSync(runner.at('home', '.codex', 'auth.json'), 'utf8')).toBe(PERSON);
    expect(runner.claims.at(-1)!.signIns).toEqual([{ loginId: 'login_own', agent: 'codex', signedIn: true }]);
    expect(runner.lines.join('\n')).not.toMatch(/ABCD-1234|raw-sign-in-output/);
  });

  it('leaves nothing behind where it was not approved, and never says what the program wrote', async () => {
    const runner = codexRunner({ approved: false });
    await runner.serve([agentTest(OWN, true)], { when: canSignIn, diagnosticRoot: runner.at('diagnostics') });
    expect(runner.reports('test_1').at(-1)).toEqual({ done: ['agent'], state: 'failed', approve: null, problem: SIGNED_OUT });
    expect(runner.claims.at(-1)!.signIns).toEqual([]);
    expect(existsSync(runner.at('diagnostics'))).toBe(false);
    expect(JSON.stringify([runner.lines, runner.reports('test_1')])).not.toContain('raw-sign-in-output');
  });

  it('is offered only by a Codex that has one, on a system that keeps the folder private', () => {
    const offered = (version: string | undefined, platform: NodeJS.Platform = 'linux') => codexDriver.signIn!.offered(version, platform);
    expect(['0.118.0', '0.179.0', '1.0.0', undefined].map((version) => offered(version))).toEqual([true, true, true, true]);
    expect([offered('0.117.9'), offered('0.118.0-alpha.2'), offered('0.179.0', 'win32'), offered(undefined, 'win32')]).toEqual([false, false, false, false]);
  });
});

describe('the sign-ins a runner reports', () => {
  it('say which has ended, until it works again', async () => {
    const runner = codexRunner({ refused: true });
    runner.hold('login_own');
    runner.hold('login_two');
    await runner.serve([job(OWN)]);
    const signedIn = (): Record<string, boolean> => Object.fromEntries((runner.claims.at(-1)!.signIns as { loginId: string; signedIn: boolean }[]).map((held) => [held.loginId, held.signedIn]));
    expect(signedIn()).toEqual({ login_own: false, login_two: true });
    expect((runner.claims.at(-1)!.harnesses as { authenticated: boolean }[])[0]!.authenticated).toBe(true);
    runner.setPlan({});
    await runner.serve([agentTest(OWN)]);
    expect(signedIn()).toEqual({ login_own: true, login_two: true });
  });

  it('mark an ended login in its own folder only, and keep a login in nothing but a plain file', () => {
    const runner = codexRunner();
    const logins = runnerLogins(runner.at('runner', 'logins'));
    const folder = runner.hold('login_own'), elsewhere = runner.at('elsewhere');
    symlinkSync(elsewhere, join(folder, '.myco-ended'));
    logins.observed('codex', 'login_own', false);
    expect([existsSync(elsewhere), logins.held()]).toEqual([false, [{ loginId: 'login_own', agent: 'codex', signedIn: false }]]);
    const linked = logins.prepare('codex', 'login_linked');
    symlinkSync(elsewhere, linked.file);
    expect(() => logins.prepare('codex', 'login_linked')).toThrow('not a file');
  });

  it('go with the login the server removed, and nothing else does', async () => {
    const runner = codexRunner();
    const [gone, kept] = [runner.hold('login_own'), runner.hold('login_two')];
    mkdirSync(runner.at('runner', 'runs'));
    symlinkSync(kept, runner.at('runner', 'logins', 'codex', 'login_link'));
    await runner.serve([{ claimed: false, reason: 'no_work', removedLogins: ['login_own', 'login_link', '..', '.', '../../runs', 7] }]);
    expect(existsSync(gone)).toBe(false);
    expect([kept, runner.at('runner', 'runs'), runner.at('home', '.codex', 'auth.json')].map((path) => existsSync(join(path)))).toEqual([true, true, true]);
    expect(() => runnerLogins(runner.at('runner', 'logins')).prepare('codex', '..')).toThrow();
  });
});
