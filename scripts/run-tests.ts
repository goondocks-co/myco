#!/usr/bin/env node
// Runs Bun test files, each in a process of its own, several at once.
//   npm test                         every test
//   npm test -- tests/member         one folder or file; other arguments go to Bun
// MYCO_TEST_SHARD=2/6 runs one part, MYCO_TEST_JOBS sets how many files run at once, MYCO_TEST_FILE_LIST names a file
// that lists the test files to run.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const say = (line: string) => process.stdout.write(`[run-tests] ${line}\n`);

// Generated sources are built with the caller's environment, once for a run and the runs it starts.
const checkout = fs.realpathSync(REPO);
if (process.env.MYCO_PREPARED_REPO !== checkout) {
  for (const script of ['gen-worker-bundle.ts', 'gen-ui-assets.ts']) {
    const { status, error } = spawnSync(process.execPath, ['--import', 'tsx', `packages/myco/scripts/${script}`], { cwd: REPO, stdio: ['ignore', 'ignore', 'inherit'] });
    if (error) throw error;
    if (status !== 0) process.exit(status ?? 1);
  }
  process.env.MYCO_PREPARED_REPO = checkout;
}

const { BUILD_JOB_FILES, DEFAULT_TEST_TIMEOUT_MS, parseShard, selectShard } = await import('./test-shards.ts');
const { infrastructureFaultSignature, logHasUncarriedError } = await import('./infrastructure-faults.ts');
const { redactSecrets } = await import('./redact-secrets.ts');
const { sandboxTestHome } = await import('./test-environment.ts');
const { RUNNER_REMOVED_DASHBOARD_PACKAGES } = await import('./ensure-deps.ts');
const { createTestTempRun, finishTestTempRun } = await import('./test-temp-root.ts');
const { registerTestProcess, stopRegisteredTestProcesses, stopTestProcessGroup } = await import('./test-process-tree.ts');

const take = (name: string): string | undefined => { const value = process.env[name]; delete process.env[name]; return value; };
const shard = parseShard(take('MYCO_TEST_SHARD'));
const list = take('MYCO_TEST_FILE_LIST');
const count = (name: string, otherwise: number): number => {
  const value = take(name) ?? String(otherwise);
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`${name} must be a whole number above 0, not "${value}"`);
  return Number(value);
};
const jobs = count('MYCO_TEST_JOBS', process.env.CI ? os.availableParallelism() : Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 2))));
const FILE_LIMIT_MS = count('MYCO_TEST_FILE_LIMIT_MS', 600_000);
const reports = path.resolve(take('MYCO_TEST_REPORT_DIR') ?? path.join(REPO, 'target/test-reports'));

const isTest = (file: string) => /[._]test\.tsx?$/.test(file);
const under = (target: string): string[] => fs.statSync(target).isFile() ? [target]
  : fs.readdirSync(target, { recursive: true, encoding: 'utf8' }).map((name) => path.join(target, name)).filter((file) => /\.test\.tsx?$/.test(file));
const args = process.argv.slice(2);
const targets = args.filter((arg) => !arg.startsWith('-') && fs.existsSync(path.resolve(REPO, arg)));
const options = args.filter((arg) => !targets.includes(arg));
const missing = options.filter((arg) => /^(\.\/)?tests\/|\.test\.tsx?$/.test(arg));
if (missing.length > 0) throw new Error(`No such test: ${missing.join(', ')}`);
const chosen = list !== undefined ? fs.readFileSync(list, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean)
  : (targets.length > 0 ? targets : ['tests']).flatMap((target) => under(path.resolve(REPO, target)));
const files = [...new Set(chosen.map((file) => path.relative(REPO, path.resolve(REPO, file)).split(path.sep).join('/')))].filter(isTest).sort()
  .filter((file) => targets.length > 0 || !BUILD_JOB_FILES.includes(file));
if (files.length === 0) throw new Error('No test file matches');

/** How long a file took when last recorded: it orders the work and shares it out, and decides nothing else. */
const recorded: Record<string, number> = JSON.parse(fs.readFileSync(path.join(REPO, 'scripts/test-durations.json'), 'utf8')).files;
const weight = (file: string) => recorded[file] ?? 1_000;
interface Piece { name: string; file: string; env: NodeJS.ProcessEnv }
const PARITY = 'tests/parity/parity.test.ts';
/** The parity scenarios share one file, so their run is shared out by scenario and store: as many parts as run at once. A shard takes every nth part, as the heaviest come first. */
const parity = process.env.MYCO_PARITY !== undefined && files.length === 1 && files[0] === PARITY;
const parts = parity && !process.env.MYCO_PARITY_ONLY ? jobs : 1;
const queue: Piece[] = parity
  ? Array.from({ length: parts }, (_, index) => `${index * shard.count + shard.index}/${shard.count * parts}`)
    .map((part) => ({ name: parts * shard.count > 1 ? `${PARITY} ${part}` : PARITY, file: PARITY, env: { MYCO_PARITY_SHARD: part } }))
  : selectShard(files, shard, weight).sort((a, b) => weight(b) - weight(a)).map((file) => ({ name: file, file, env: {} }));

const pinned = fs.readFileSync(path.join(REPO, '.bun-version'), 'utf8').trim();
const bun = process.env.MYCO_TEST_BUN ?? 'bun';
const version = spawnSync(bun, ['--version'], { encoding: 'utf8' }).stdout?.trim();
if (!version) throw new Error(`Cannot run ${bun}; install Bun ${pinned}`);
if (version !== pinned) say(`WARNING: this is Bun ${version}; CI and the release use ${pinned}`);

if (queue.some(({ file }) => file.endsWith('.tsx'))) {
  // The dashboard's own copies of React and what binds to it would give a test two Reacts.
  for (const name of RUNNER_REMOVED_DASHBOARD_PACKAGES) fs.rmSync(path.join(REPO, 'packages/myco-server/ui/node_modules', name), { recursive: true, force: true });
}

process.env.MYCO_TEST_RUN_PARENT_TMPDIR = os.tmpdir();
const run = createTestTempRun();
process.env.MYCO_TEST_REAL_HOME = os.userInfo().homedir;
const ownPath = process.env.PATH;
/** The environment of one test file: a home, lock root and tool path no other file and no person's Myco shares. */
function sandbox(): NodeJS.ProcessEnv {
  process.env.PATH = ownPath;
  sandboxTestHome(run.root);
  return { ...process.env, MYCO_TEAM_LEGACY_HOMES: '', MYCO_TEST_PER_USER_LOCKS_ROOT: fs.mkdtempSync(path.join(run.root, 'locks-')) };
}

/** Each running file, with the folder that names its process and no other file's: Windows ends the processes a folder names. */
const running = new Map<ChildProcess, { name: string; since: number; own: string }>();
const stop = (child: ChildProcess, own: string) => { if (child.pid) stopTestProcessGroup(child.pid, 'SIGKILL', own); };
process.on('exit', () => finishTestTempRun(run, () => {
  for (const [child, { own }] of running) stop(child, own);
  stopRegisteredTestProcesses(run.root);
}));
for (const [signal, number] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]] as const) process.on(signal, () => process.exit(128 + number));

interface Result { name: string; ms: number; passed: boolean; output: string; why: string }
function start({ name, file, env }: Piece): Promise<Result> {
  const since = Date.now();
  const preloads = [...(file.endsWith('.tsx') ? ['./tests/setup/jsdom.ts'] : []), './tests/setup/sandbox-preload.ts'];
  const child = spawn(bun, ['test', ...preloads.flatMap((preload) => ['--preload', preload]), '--timeout', String(DEFAULT_TEST_TIMEOUT_MS), ...options, `./${file}`],
    { cwd: REPO, env: { ...sandbox(), ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const own = fs.mkdtempSync(path.join(run.root, 'process-'));
  running.set(child, { name, since, own });
  if (child.pid) registerTestProcess(child, own);
  return new Promise((resolve) => {
    let output = '';
    let why = '';
    for (const stream of [child.stdout, child.stderr]) { stream.setEncoding('utf8'); stream.on('data', (text: string) => { output += text; }); }
    const limit = setTimeout(() => { why = `still running after ${FILE_LIMIT_MS / 1000} s`; stop(child, own); }, FILE_LIMIT_MS);
    const settle = (code: number | null) => {
      clearTimeout(limit);
      if (!running.delete(child)) return;
      const text = stripVTControlCharacters(output);
      if (!why && code !== 0) why = `Bun ended with ${code ?? 'a signal'}`;
      if (!why && !/^Ran [1-9]\d* tests? across/m.test(text)) why = 'no test ran';
      if (!why && (/^\(fail\)\s/m.test(text) || logHasUncarriedError(text))) why = 'Bun reported a failure and ended with 0';
      resolve({ name, ms: Date.now() - since, passed: why === '', output, why });
    };
    child.on('error', (error) => { why = String(error); settle(1); });
    child.on('exit', (code) => {
      // What a test left behind goes with its file. One that left the group can still hold the output open.
      if (process.platform !== 'win32') stop(child, own);
      setTimeout(() => { settle(code); child.stdout.destroy(); child.stderr.destroy(); }, 1_000).unref();
    });
    child.on('close', settle);
  });
}

fs.rmSync(reports, { recursive: true, force: true });
fs.mkdirSync(reports, { recursive: true });
const began = Date.now();
const results: Result[] = [];
const total = queue.length;
say(`${total} ${parity ? 'parts' : 'files'}${shard.count > 1 ? ` (part ${shard.index} of ${shard.count})` : ''}, ${jobs} at once`);
const waiting = setInterval(() => {
  const slow = [...running.values()].filter(({ since }) => Date.now() - since > 60_000).map(({ name, since }) => `${name} (${Math.round((Date.now() - since) / 1000)} s)`);
  if (slow.length > 0) say(`still running: ${slow.join(', ')}`);
}, 30_000);
await Promise.all(Array.from({ length: Math.min(jobs, total) }, async () => {
  for (let piece = queue.shift(); piece !== undefined; piece = queue.shift()) {
    let result = await start(piece);
    const fault = result.passed ? null : infrastructureFaultSignature(result.output);
    if (fault !== null) {
      say(`${piece.name} met "${fault}", which is not the test's own; running it once more`);
      if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- Ran again after "${fault}": ${piece.name}\n`);
      result = await start(piece);
    }
    results.push(result);
    const output = redactSecrets(result.output);
    fs.writeFileSync(path.join(reports, `${piece.name.replace(/[^\w.-]+/g, '_')}.log`), output);
    say(`${result.passed ? 'passed' : 'FAILED'} ${(result.ms / 1000).toFixed(1)} s  ${piece.name}${result.why ? ` (${result.why})` : ''}`);
    if (!result.passed) process.stdout.write(`${output}\n`);
  }
}));
clearInterval(waiting);
fs.writeFileSync(path.join(reports, 'times.json'), JSON.stringify(Object.fromEntries(results.map(({ name, ms }) => [name, ms]).sort()), null, 2) + '\n');

const failed = results.filter((result) => !result.passed);
say(`${results.length - failed.length} files passed, ${failed.length} failed, in ${Math.round((Date.now() - began) / 1000)} s`);
for (const { name, why, output } of failed) {
  console.error(`FAILED ${name} (${why})`);
  for (const line of new Set(stripVTControlCharacters(redactSecrets(output)).split('\n').filter((text) => /^\(fail\)|^error: /.test(text)))) console.error(`  ${line}`);
}
process.exitCode = failed.length > 0 ? 1 : 0;
