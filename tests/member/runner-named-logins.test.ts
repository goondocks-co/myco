import { describe, expect, it, spyOn } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { AGENT_TEST_CAPABILITY, NAMED_LOGIN_CAPABILITY, RUNNER_SIGN_IN_CAPABILITY } from '@goondocks/myco-shared/agents-list';
import { groupAlive } from '@myco/runner/process-group.js';
import * as births from '@myco/utils/process-birth.js';
import { driverFor } from '@myco/runner/drivers/registry.js';
import { launchEnvironment } from '@myco/runner/drivers/stream.js';
import { listHarnessModels } from '@myco/runner/models.js';
import { runnerLogins } from '@myco/runner/runner-logins.js';
import { signInTurns } from '@myco/runner/sign-in-turns.js';
import { agentTest, codexRunner, job } from '../helpers/codex-stand-in.js';
import { processAlive } from '../support/process-alive.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from '../support/fenced-fs.mjs';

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

  it('ends a helper of that agent that outlives it', () => beside(ENDS_BEFORE_ITS_HELPER, async (pid) => {
    const { turn } = await recorded([{ pid, born: processBirth(pid) }]);
    await hurried(turn);
    while (groupAlive(pid)) await Bun.sleep(20); // Killed is not yet gone: the system still has to collect it.
  }), 30_000);

  it('signals no process it can no longer prove is that agent', () => beside('trap "" TERM; echo up; while :; do sleep 1; done', async (pid) => {
    const { turn } = await recorded([{ pid, born: processBirth(pid) }]);
    let looks = 0;
    const real = births.processBirth, birth = spyOn(births, 'processBirth').mockImplementation((asked) => asked !== pid || (looks += 1) <= 2 ? real(asked) : null);
    try { await expect(hurried(turn)).rejects.toThrow(`process group ${pid}`); } finally { birth.mockRestore(); }
    expect(processAlive(pid)).toBe(true);
  }), 30_000);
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
});

describe('the sign-ins a runner reports', () => {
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
