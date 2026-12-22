// Gate G1, timed (#1561): how long a compiled binary takes to answer each hook doing its real work.
//
// Usage: bun scripts/measure-hook-work.ts <binary> [--runs N (30)] [--scale S] [--prefix "arch -x86_64"] [--repo DIR] [--scratch-root DIR]
//
// Each run exercises session start, a prompt, a tool call's pre and post, a delegated agent's start and stop, the
// turn's end and the session's end, plus Claude Code's recall hook with nothing held, in a git repository joined to a loopback
// port nothing listens on, which refuses every connection at once: once with the credential read from the registry
// and once from the environment, whose turn and session ends deliver in the hook by design. Over `--runs` sessions,
// each hook's median must stay inside its budget times `--scale`, and its second-slowest run inside a ceiling: one
// stalled run on a shared runner passes, while a hook waiting on something exceeds it run after run. The scale is 1 where Linux runs natively, 2 on the
// shared macOS runner and 3 on the Windows one, where a hook that does nothing already takes about 110 ms against
// Linux's 40. This measures how long each hook's own work takes; that no hook dials the Deployment is G1's to prove
// (`tests/member/hook-no-network.test.ts`, against one that never answers).
//
// Everything runs under a scratch directory and a scratch MYCO_HOME, removed at the end; the detached helpers the
// registry's hooks start are ended first.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeRegistryEntry, REGISTRY_VERSION } from '../src/member/registry.ts';
import { ENV_MEMBER_TOKEN, ENV_PROJECT, ENV_SERVER_URL } from '../src/member/credential.ts';
import { GIT_AT_TURN_END_FEATURE } from '@goondocks/myco-shared/member-protocol';
import { cacheDeploymentFeatures } from '../src/member/context-cache.ts';
import { removeHelperFolder } from '../src/member/helper.ts';
import { reportTimingBreach, timingGateReports } from '../../../scripts/timing-gate.ts';

const args = process.argv.slice(2);
const binary = args[0];
const flag = (name: string, fallback: string): string => {
  const i = args.indexOf(name);
  return i === -1 || i + 1 >= args.length ? fallback : args[i + 1];
};
if (!binary || !fs.existsSync(binary)) {
  process.stderr.write(`[hook-work] no binary at ${binary ?? '(none given)'}\n`);
  process.exit(2);
}
// Thirty sessions: the median of each hook's runs is its typical cost, which a stall on a shared runner (a scan, a
// page-in) does not move.
const runs = Number(flag('--runs', '30'));
const scale = Number(flag('--scale', process.platform === 'linux' ? '1' : process.platform === 'darwin' ? '2' : '3'));
const prefix = flag('--prefix', '').split(' ').filter(Boolean);

/**
 * Each hook's median budget, in ms, where Linux runs natively: about half again the slowest median a CI runner has
 * shown (one runner instance is up to 40% slower than the next). No hook starts git for the repository's identity
 * (`utils/git-files.ts`); turn and session ends ask git whether tracked files changed, both queries at once.
 */
const BUDGET_MS: Record<string, number> = {
  'session-start': 100,
  'user-prompt-submit': 100,
  'pre-tool-use': 70,
  'prompt-recall': 70,
  'post-tool-use': 100,
  'subagent-start': 100,
  'subagent-stop': 100,
  stop: 120,
  'session-end': 130,
};
/** The slowest any one run of any hook may be, times the scale: past every runner stall seen, short of any wait. */
const CEILING_MS = 1_000;
const SYMBIONT = 'copilot';
const PROJECT = 'proj_hookwork';
/** A loopback port nothing listens on: every dial is refused at once. */
const DEPLOYMENT = 'http://127.0.0.1:9';

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(flag('--scratch-root', process.platform === 'win32' ? os.tmpdir() : '/tmp'), 'myco-hook-work-')));
// `--repo`: measure in a repository of the caller's (a throwaway clone of a large one, say). One carrying a runtime pin
// is refused: a hook run there re-executes into the pinned binary, under its home, and would capture into it.
const given = flag('--repo', '');
if (given !== '' && fs.existsSync(path.join(given, '.myco', 'runtime.command'))) {
  process.stderr.write(`[hook-work] ${given} pins a runtime (.myco/runtime.command): measure in a throwaway clone instead\n`);
  process.exit(2);
}
const repo = given !== '' ? path.resolve(given) : path.join(scratch, 'repo');
const git = (...gitArgs: string[]) => spawnSync('git', gitArgs, { cwd: repo, encoding: 'utf-8' });
if (given === '') {
  fs.mkdirSync(repo);
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
}
const command = [...prefix, path.resolve(binary)];

function homeFor(source: 'registry' | 'env'): { home: string; env: NodeJS.ProcessEnv } {
  const home = path.join(scratch, `home-${source}`);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'machine_id'), `machine_hookwork_${source}`);
  const env: NodeJS.ProcessEnv = { ...process.env, MYCO_HOME: home };
  for (const key of [ENV_SERVER_URL, ENV_MEMBER_TOKEN, ENV_PROJECT, 'MYCO_JOIN_CODE']) delete env[key];
  if (source === 'registry') {
    const at = Date.now();
    writeRegistryEntry({
      version: REGISTRY_VERSION, projectId: PROJECT, serverUrl: DEPLOYMENT, token: 'mt_hookwork', root: repo,
      machineId: `machine_hookwork_${source}`, joinedAt: at, updatedAt: at, expiresAt: at + 86_400_000,
    }, { mycoHome: home });
  } else {
    Object.assign(env, { [ENV_SERVER_URL]: DEPLOYMENT, [ENV_MEMBER_TOKEN]: 'mt_hookwork', [ENV_PROJECT]: PROJECT });
  }
  cacheDeploymentFeatures(DEPLOYMENT, ['turn', GIT_AT_TURN_END_FEATURE], home);
  return { home, env };
}

const times: Record<string, number[]> = {};
function hook(source: string, env: NodeJS.ProcessEnv, name: string, input: Record<string, unknown>, symbiont: string = SYMBIONT): void {
  const started = process.hrtime.bigint();
  const run = spawnSync(command[0], [...command.slice(1), 'hook', name, '--symbiont', symbiont, '--credential', source], {
    cwd: repo, env, input: JSON.stringify(input), encoding: 'utf-8', timeout: 30_000,
  });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  if (run.status !== 0) {
    process.stderr.write(`[hook-work] ${source} ${name} exited ${run.status ?? run.signal}: ${run.stderr}\n`);
    process.exit(1);
  }
  (times[`${source} ${name}`] ??= []).push(ms);
}

function session(source: 'registry' | 'env', env: NodeJS.ProcessEnv, i: number): void {
  const sessionId = `sess-hookwork-${source}-${i}`;
  const transcript = path.join(scratch, `${sessionId}.jsonl`);
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } })}\n`);
  const base = { session_id: sessionId, sessionId, transcript_path: transcript, cwd: repo };
  hook(source, env, 'session-start', { ...base, hook_event_name: 'SessionStart' });
  hook(source, env, 'prompt-recall', { ...base, hook_event_name: 'PostToolUse' }, 'claude-code');
  hook(source, env, 'user-prompt-submit', { ...base, hook_event_name: 'UserPromptSubmit', prompt: `prompt ${i}` });
  hook(source, env, 'pre-tool-use', { ...base, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/a' } });
  hook(source, env, 'post-tool-use', { ...base, hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: '/a' }, tool_response: 'ok' });
  hook(source, env, 'subagent-start', { ...base, hook_event_name: 'SubagentStart', agent_id: `a${i}`, agent_type: 'Explore' });
  hook(source, env, 'subagent-stop', { ...base, hook_event_name: 'SubagentStop', agent_id: `a${i}`, agent_type: 'Explore' });
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'done' } })}\n`);
  hook(source, env, 'stop', { ...base, hook_event_name: 'Stop', last_assistant_message: 'done' });
  hook(source, env, 'session-end', { ...base, hook_event_name: 'SessionEnd' });
}

let failed = false;
const homes: string[] = [];
try {
  for (const source of ['registry', 'env'] as const) {
    const { home, env } = homeFor(source);
    homes.push(home);
    // One session unmeasured, to warm the file cache.
    session(source, env, -1);
    for (const name of Object.keys(times)) delete times[name];
    for (let i = 0; i < runs; i++) session(source, env, i);
    for (const name of Object.keys(BUDGET_MS)) {
      const sorted = [...(times[`${source} ${name}`] ?? [])].sort((a, b) => a - b);
      const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
      const budget = BUDGET_MS[name] * scale;
      const ceiling = CEILING_MS * scale;
      const over = pick(0.5) > budget || (sorted.at(-2) ?? sorted.at(-1)!) > ceiling;
      failed ||= over;
      process.stdout.write(`[hook-work] ${source.padEnd(8)} ${name.padEnd(18)} p50 ${pick(0.5).toFixed(1).padStart(6)} ms  p95 ${pick(0.95).toFixed(1).padStart(6)} ms  max ${sorted.at(-1)!.toFixed(1).padStart(6)} ms  (median budget ${budget} ms, ceiling ${ceiling} ms)${over ? '  OVER' : ''}\n`);
    }
  }
} finally {
  // The registry's hooks started a helper apart from themselves, which waits to send to the Deployment that never
  // answers, and is told to stop.
  const home = path.join(scratch, 'home-registry');
  if (fs.existsSync(home)) {
    removeHelperFolder({ projectId: PROJECT, serverUrl: DEPLOYMENT, mycoHome: home, timeoutMs: 15_000 }, (remove) => remove());
  }
  // Windows deletes no folder a process still runs in, and the helper ends just after it lets go. Bun's own `maxRetries` tries once.
  for (const deadline = Date.now() + 10_000; ;) {
    try { fs.rmSync(scratch, { recursive: true, force: true }); break; }
    catch (error) { if (Date.now() >= deadline) throw error; Bun.sleepSync(200); }
  }
}
if (failed) {
  const breach = '[hook-work] a hook is over its budget';
  if (timingGateReports()) {
    reportTimingBreach(breach);
  } else {
    process.stderr.write(`${breach}\n`);
    process.exit(1);
  }
}
