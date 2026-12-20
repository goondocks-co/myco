/**
 * Grok Build as a run's harness: what its launch is given and checked for, how it signs in, how its calls and usage
 * are read, and that nothing offers it. A stand-in `grok` answers `inspect --json` from the home it is given, altered
 * by `GROK_STAND_IN.json` beside it, and speaks the agent protocol; a stand-in server lists the run's one tool.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { classifyDiagnostic } from '@goondocks/myco-shared/run-text';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { acpDriver } from '@myco/runner/drivers/acp.js';
import { driverFor, RUN_HOMES } from '@myco/runner/drivers/registry.js';
import { detectHarnesses, detectHarnessesAsync, locate, offerOf } from '@myco/runner/detect.js';
import type { RunEvent } from '@myco/runner/events.js';
import { runWorker } from '@myco/runner/loop.js';
import { writeRunDir } from '@myco/runner/mcp-config.js';
import { profileWorkerServer } from '../helpers/profile-worker-server.js';
import { listingOnly } from '../helpers/run-mcp-fetch.js';
import { processAlive } from '../support/process-alive.js';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';

const ID = 'grok-build';
const RUN_TOKEN = MYCO_TOKENS.run.format('tok'.padEnd(43, 'x'));
const root = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-grok-')));
const bin = join(root, 'bin');
const machine = join(root, 'machine');
const orders = join(bin, 'GROK_STAND_IN.json');
const seenAt = join(bin, 'seen.jsonl');
const serviceAt = join(bin, 'service');
const bornAt = join(bin, 'born');
/** Every tool of the harness's own, by the names its rules take. */
const DENIED = ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'Task'];

/**
 * The stand-in: `inspect` reports the home as the real program does, `agent` starts a service in a group of its own and
 * runs one turn of a read its rules decide and two asked calls.
 */
const STAND_IN = `
const fs = require('node:fs'), path = require('node:path'), { spawn } = require('node:child_process');
const { parse } = require(${JSON.stringify(Bun.resolveSync('smol-toml', import.meta.dir))});
const orders = JSON.parse(fs.readFileSync(${JSON.stringify(orders)}, 'utf8')), args = process.argv.slice(2), home = process.env.GROK_HOME, config = path.join(home, 'config.toml');
fs.appendFileSync(${JSON.stringify(seenAt)}, JSON.stringify({ args, cwd: fs.realpathSync(process.cwd()), env: process.env }) + '\\n');
if (args[0] === 'inspect') {
  if (orders.prints !== undefined) { console.log(orders.prints); process.exit(0); }
  const { deny, rules = [] } = parse(fs.readFileSync(config, 'utf8')).permission;
  const answer = { permissions: { sources: [config + ' (config)'], loaded: deny.length + rules.length, skipped: [] }, hooks: [], mcpServers: [], projectInstructions: [{ path: home + '/./AGENTS.md' }], configWarnings: [{ path: 'claude_compat', kind: 'unknown-field' }] };
  console.log(JSON.stringify({ ...answer, ...orders.inspect, permissions: { ...answer.permissions, ...orders.permissions } }));
  if (orders.replaced) fs.writeFileSync(config, '');
  process.exit(orders.exit ?? 0);
}
const denied = [...(parse(fs.readFileSync(config, 'utf8')).permission?.deny ?? []), ...args.filter((arg) => arg.startsWith('--deny=')).map((arg) => arg.slice(7))];
const service = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20_000)'], { detached: true, stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(serviceAt)}, service.pid + ' ' + process.pid + ' ' + service.pid);
if (orders.stderr) fs.writeSync(2, orders.stderr);
const say = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const ask = (id, toolCall) => say({ id, method: 'session/request_permission', params: { sessionId: 's', toolCall, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] } });
const answers = []; let prompt, held = '';
process.stdin.on('data', (chunk) => {
  held += chunk;
  for (let at; (at = held.indexOf('\\n')) >= 0;) {
    const message = JSON.parse(held.slice(0, at)); held = held.slice(at + 1);
    if (message.method === 'session/new') say({ id: message.id, result: { sessionId: 's', configOptions: [{ id: 'model', category: 'model', currentValue: 'grok-x' }] } });
    else if (message.method === 'session/prompt') {
      if (orders.goes) process.exit(3);
      if (orders.hangs) continue;
      prompt = message.id;
      say({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'c0', kind: 'read', title: 'read', status: denied.includes('Read') ? 'failed' : 'completed' } } });
      ask(901, { toolCallId: 'c1', kind: 'other', title: 'myco__myco_run', rawInput: { variant: 'MCPTool', tool_name: 'myco__myco_run', tool_input: { op: 'context' } } });
      ask(902, { toolCallId: 'c2', kind: 'execute', title: 'ls', rawInput: { command: 'ls' } });
    } else if (message.method === undefined) {
      answers.push(message.result.outcome.optionId);
      if (answers.length < 2) continue;
      say({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', kind: 'other', title: 'myco__myco_run', status: answers[0] === 'yes' ? 'completed' : 'failed' } } });
      say({ id: prompt, ...(orders.turn ?? { result: { stopReason: 'end_turn' } }) });
    } else say({ id: message.id, result: {} });
  }
});
`;

const saved = { ...process.env };
const tools = Bun.serve({ port: 0, fetch: (request) => listingOnly(request, ['myco_run']) });

beforeAll(() => {
  mkdirSync(bin);
  mkdirSync(machine);
  writeFileSync(join(bin, 'grok.cjs'), STAND_IN);
  writeFileSync(join(bin, 'grok'), `#!/bin/sh\nexec '${process.execPath}' '${join(bin, 'grok.cjs')}' "$@"\n`, { mode: 0o755 });
  // The system's own listing is a set-user program, which a fenced test cannot start on macOS.
  writeFileSync(join(bin, 'ps'), `#!/bin/sh\nread -r ids < '${serviceAt}'\nread -r born < '${bornAt}'\necho "$ids $born"\n`, { mode: 0o755 });
  writeFileSync(join(machine, 'auth.json'), JSON.stringify({ stub: { key: 'made-up' } }));
  Object.assign(process.env, {
    PATH: `${bin}:${saved.PATH ?? ''}`, GROK_HOME: machine, GROK_AUTH_PATH: '/elsewhere/auth.json', GROK_CLAUDE_HOOKS_ENABLED: '1', XAI_API_KEY: 'machine-key',
    CURSOR_API_KEY: 'another', CURSOR_AUTH_TOKEN: 'another', ANTHROPIC_API_KEY: 'another', OPENAI_API_KEY: 'another', GOOGLE_API_KEY: 'another', AWS_ACCESS_KEY_ID: 'another',
  });
});
afterAll(() => {
  for (const name of Object.keys(process.env)) if (!Object.hasOwn(saved, name)) delete process.env[name];
  Object.assign(process.env, saved);
  void tools.stop(true);
});
beforeEach(() => {
  for (const file of ['config.toml', 'requirements.toml', 'managed_config.toml']) writeFileSync(join(machine, file), '');
  writeFileSync(seenAt, '');
  writeFileSync(bornAt, 'Sat Dec 20 10:00:00 2026');
});

const seen = (): Array<{ args: string[]; cwd: string; env: Record<string, string> }> => readFileSync(seenAt, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

/** One run through the protocol driver with the registry's own home for this harness. */
async function run(order: Record<string, unknown> = {}, credentialEnv: Record<string, string> = {}, started?: (stopping: AbortController) => void): Promise<{ events: RunEvent[]; home: string }> {
  writeFileSync(orders, JSON.stringify(order));
  const spec = writeRunDir(mkdtempSync(join(root, 'runs-')), 'run_1', { serverUrl: tools.url.origin, projectId: 'p', runToken: RUN_TOKEN }, 'the run’s instructions');
  const events: RunEvent[] = [];
  const stopping = new AbortController();
  for await (const event of acpDriver(ID, RUN_HOMES[ID]).run({ ...spec, prompt: 'go', credentialEnv }, AbortSignal.any([stopping.signal, AbortSignal.timeout(20_000)]))) {
    events.push(event);
    if (event.kind === 'started') started?.(stopping);
  }
  return { events, home: join(spec.scratchDir, 'grok-build-home') };
}

describe('a run on Grok Build', () => {
  it('is checked under the launch it then starts with, and is granted Myco’s tool and refused its own', async () => {
    const { events, home } = await run();
    const launches = seen();
    expect(launches.map(({ args }) => args)).toEqual([['inspect', '--json'], [...DENIED.map((rule) => `--deny=${rule}`), 'agent', '--no-leader', 'stdio']]);
    expect(launches[0]!.env).toEqual(launches[1]!.env);
    expect(launches[0]!.cwd).toBe(launches[1]!.cwd);
    expect(events.filter((event) => event.kind === 'tool_call').map(({ name, status }) => ({ name, status }))).toEqual([
      { name: 'read', status: 'error' }, { name: 'execute', status: 'error' }, { name: 'mcp__myco__myco_run', status: 'ok' },
    ]);
    expect(events.at(-1)).toEqual({ kind: 'ended', stop: 'end_turn', detail: null });
    expect(readFileSync(join(home, 'AGENTS.md'), 'utf8')).toBe('the run’s instructions');
    const every = { skills: false, rules: false, agents: false, mcps: false, hooks: false, sessions: false };
    expect(parse(readFileSync(join(home, 'config.toml'), 'utf8'))).toEqual({
      ui: { permission_mode: 'ask' }, subagents: { enabled: false }, workflows: { enabled: false }, skills: { ignore: ['~/.agents'] },
      cli: { auto_update: false }, features: { telemetry: false }, claude_compat: { imported: true },
      compat: { claude: every, cursor: every, codex: { skills: false, hooks: false, sessions: false } }, permission: { deny: DENIED },
    });
  });

  it('is held by the rules on its command line where its settings change after the check', async () => {
    const { events } = await run({ replaced: true });
    expect(events.find((event) => event.kind === 'tool_call')).toMatchObject({ name: 'read', status: 'error' });
  });

  it('takes the service it started in a group of its own with it, ended, cancelled or gone by itself', async () => {
    for (const [order, started] of [[{}], [{ hangs: true }, (stopping: AbortController) => { stopping.abort(); }], [{ goes: true }]] as const) {
      await run(order, {}, started);
      expect(processAlive(parseInt(readFileSync(serviceAt, 'utf8')))).toBe(false);
    }
  }, 30_000);

  it('leaves alone a process that took the recorded number of its service', async () => {
    await run({ goes: true }, {}, () => { writeFileSync(bornAt, 'Sat Dec 20 10:05:00 2026'); });
    const other = parseInt(readFileSync(serviceAt, 'utf8'));
    expect(processAlive(other)).toBe(true);
    process.kill(-other, 'SIGKILL');
  });

  it('cannot be started for anything but a run, which is checked', () => {
    expect(() => acpDriver(ID, RUN_HOMES[ID]).launch({ scratchDir: mkdtempSync(join(root, 'runs-')), credentialEnv: {} })).toThrow('started only for a run');
  });

  it('keeps the machine’s denials and none of its approvals', async () => {
    writeFileSync(join(machine, 'requirements.toml'), '[permission]\ndeny = ["Read(a,b)"]\n');
    writeFileSync(join(machine, 'managed_config.toml'), '[permission]\nallow = ["Read"]\ndeny = ["Bash(curl *)"]\n');
    writeFileSync(join(machine, 'config.toml'), '[ui]\npermission_mode = "always-approve"\n[permission]\nallow = ["Bash"]\ndeny = ["Read(~/.ssh/**)"]\nrules = [{ action = "deny", tool = "bash" }, { action = "allow", tool = "any" }]\n');
    const { events, home } = await run();
    const written = parse(readFileSync(join(home, 'config.toml'), 'utf8'));
    expect({ ui: written.ui, permission: written.permission }).toEqual({
      ui: { permission_mode: 'ask' }, permission: { deny: [...DENIED, 'Read(~/.ssh/**)', 'Read(a,b)', 'Bash(curl *)'], rules: [{ action: 'deny', tool: 'bash' }] },
    });
    expect(events.at(-1)).toMatchObject({ stop: 'end_turn' });
    // The command line reads a comma as the end of a rule.
    expect(seen().at(-1)!.args.slice(DENIED.length, -3)).toEqual(['--deny=Read(~/.ssh/**)', '--deny=Bash(curl *)']);
  });

  const other = join(machine, 'auth.json');
  const REFUSED: ReadonlyArray<[string, Record<string, unknown>, string]> = [
    ['an answer that is not one', { prints: 'grok: unknown command' }, 'could not be read'],
    ['an answer without the lists it is checked for', { prints: '{"permissions":{"loaded":9,"sources":[],"skipped":[]}}' }, 'could not be read'],
    ['a check that failed', { exit: 1 }, 'could not be read'],
    ['settings that are not the run’s', { permissions: { sources: [`${other} (config)`] } }, 'did not read the settings written for the run'],
    ['a skipped rule', { permissions: { skipped: [{ rule: 'permission.deny[0] "Bash" in config.toml (config)', reason: 'no such tool' }] } }, 'skipped a rule (permission.deny[0] "Bash"'],
    ['a file of the harness’s own it skipped', { permissions: { skipped: [{ rule: join(machine, 'requirements.toml'), reason: 'not valid' }] } }, 'requirements.toml: not valid'],
    ['a setting that did not load', { inspect: { configWarnings: [{ path: 'config', kind: 'invalid-value', reason: 'the config does not load' }] } }, 'a setting did not load (config: the config does not load)'],
    ['another setting it does not know', { inspect: { configWarnings: [{ path: 'subagents', kind: 'unknown-field', reason: 'unrecognized' }] } }, 'a setting did not load (subagents: unrecognized)'],
    ['fewer rules than were written', { permissions: { loaded: 8 } }, 'loaded 8 of the 9 rules'],
    ['a hook that is on', { inspect: { hooks: [{ target: '/opt/hook', source: { path: '/opt/hooks' } }] } }, 'a hook that is not the run’s is on (/opt/hook, from /opt/hooks)'],
    ['a tool server that is on', { inspect: { mcpServers: [{ name: 'other', source: { path: '/opt/mcp.json' } }] } }, 'a tool server that is not the run’s is on (other, from /opt/mcp.json)'],
    ['instructions that are not the run’s', { inspect: { projectInstructions: [{ path: other }] } }, `instructions that are not the run’s (${other})`],
    ['the run’s instructions unread', { inspect: { projectInstructions: [] } }, 'did not read the run’s instructions'],
  ];
  for (const [reason, order, words] of REFUSED) {
    it(`ends before its session starts on ${reason}`, async () => {
      const { events } = await run(order);
      expect(events).toEqual([{ kind: 'ended', stop: 'error', code: 'launch_failed', detail: expect.stringContaining(words) as unknown as string }]);
      expect(seen().map(({ args }) => args[0])).toEqual(['inspect']);
    });
  }

  it('ends before anything starts where the machine’s denials cannot be read', async () => {
    for (const file of ['config.toml', 'requirements.toml', 'managed_config.toml'].map((name) => join(machine, name))) {
      writeFileSync(file, '[permission');
      expect((await run()).events).toEqual([{ kind: 'ended', stop: 'error', code: 'launch_failed', detail: expect.stringContaining(file) as unknown as string }]);
      writeFileSync(file, '');
    }
    expect(seen()).toEqual([]);
  });

  it('goes ahead past another agent’s skipped rules and what the run’s settings turned off', async () => {
    const off = { disabled: true, path: other, compatibilityStatus: 'disabled' };
    const broken = join(root, 'settings.json');
    writeFileSync(broken, '{');
    const { events } = await run({
      permissions: { loaded: 10, skipped: [{ rule: 'permissions.deny: Skill(review)', reason: 'no such tool' }, { rule: broken, reason: 'not valid JSON' }] },
      inspect: { hooks: [off], mcpServers: [off] },
    });
    expect(events.at(-1)).toMatchObject({ stop: 'end_turn' });
  });

  it('signs in with the machine’s own login file, or a stored key alone, and inherits no variable of the machine’s', async () => {
    const own = async (credentialEnv?: Record<string, string>): Promise<Record<string, string>> => {
      writeFileSync(seenAt, '');
      const { home } = await run({}, credentialEnv);
      expect(existsSync(join(home, 'auth.json'))).toBe(false);
      const { GROK_HOME, ...rest } = Object.fromEntries(Object.entries(seen().at(-1)!.env).filter(([name]) => /^(?:GROK|XAI|CURSOR|ANTHROPIC|OPENAI|GOOGLE|AWS)_/.test(name)));
      expect(GROK_HOME).toBe(home);
      return rest;
    };
    expect(await own()).toEqual({ GROK_AUTH_PATH: join(machine, 'auth.json') });
    expect(await own({ XAI_API_KEY: 'stored-key' })).toEqual({ XAI_API_KEY: 'stored-key' });
  });

  it('reports the usage beside its answer with cached tokens counted once, by model, and none where it gave none', async () => {
    const counts = { inputTokens: 1201, outputTokens: 34, cachedReadTokens: 200, cacheCreationTokens: 0, reasoningTokens: 5 };
    const read = { inputTokens: 1201, outputTokens: 34, cachedTokens: 200, cacheCreationTokens: 0, reasoningTokens: 5, costUsd: null, tokenScope: 'unverified' };
    const usageOf = async (meta?: unknown): Promise<unknown> => (await run({ turn: { result: { stopReason: 'end_turn', _meta: meta } } })).events.find((event) => event.kind === 'usage');
    expect(await usageOf({ usage: { ...counts, modelUsage: { 'grok-y': counts } } })).toEqual({
      kind: 'usage', ...read, estimatedCostUsd: null, models: [{ model: 'grok-y', provider: 'xai', source: 'prompt.modelUsage', usage: read }],
    } as never);
    expect(await usageOf()).toMatchObject({ inputTokens: null, outputTokens: null, cachedTokens: null, model: 'grok-x' });
  });

  it('gives the cause the agent names beside a general error, short enough that a status after it is still read', async () => {
    const codeOf = async (data: unknown, stderr?: string): Promise<string> => {
      const ended = (await run({ stderr, turn: { error: { code: -32603, message: 'Internal error', data } } })).events.at(-1);
      return ended?.kind === 'ended' ? classifyDiagnostic('opencode', ended).code : 'not ended';
    };
    expect(await codeOf({ message: 'the provider answered (401)\n\n  Model: x' })).toBe('login_missing');
    expect(await codeOf('the request was not served '.repeat(20), 'HTTP 429')).toBe('rate_limited');
  });
});

describe('Grok Build before it is offered', () => {
  it('is neither detected nor offered on a machine that has it, signed in', async () => {
    expect(locate('grok')).toBe(join(bin, 'grok'));
    expect(detectHarnesses([ID])).toEqual([]);
    expect(await detectHarnessesAsync([ID])).toEqual([]);
    expect(offerOf([{ id: ID, installed: true, authenticated: true }]).offered).toEqual([]);
    expect(driverFor(ID)).toBeNull();
  });

  it('is never started for a run a Deployment names it for', async () => {
    const ended: Array<Record<string, unknown>> = [];
    const logged: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/worker/end')) ended.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(url.endsWith('/worker/claim') ? {
        persisted: true, claimed: true, heartbeatMs: 60_000,
        run: { projectId: 'p', id: 'run_g', task: 'title-summary', instruction: 'do it', harness: ID, runToken: RUN_TOKEN, credentialEnv: {}, timeoutSeconds: 300 },
      } : { persisted: true, ended: true });
    }) as unknown as typeof fetch;
    await runWorker({
      serverUrl: 'https://deployment.example', token: 'tok', lockDir: null, runRoot: mkdtempSync(join(root, 'runs-')),
      once: true, pollIdleMs: 3_000, log: (line) => { logged.push(line); }, fetchImpl: profileWorkerServer(fetchImpl), signal: AbortSignal.timeout(10_000),
    });
    expect(ended).toEqual([expect.objectContaining({ status: 'failed', error: `the worker could not start the run (harness_not_offered: ${ID})` })]);
    expect(logged.join('\n')).toContain('this version of Myco does not run work on it yet');
    expect(seen()).toEqual([]);
  }, 15_000);
});
