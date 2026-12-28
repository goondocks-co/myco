// The test runner may not call a failed run passed, wait for ever, leave a process or file behind, or reach a person's home.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
let dir = '';
let temp = '';
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'run-tests-')));
  temp = path.join(dir, 'temp');
  fs.mkdirSync(temp);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Writes a test file and answers its path. */
function file(name: string, body: string): string {
  const target = path.join(dir, name);
  fs.writeFileSync(target, `import { test, expect } from 'bun:test';\nimport fs from 'node:fs';\nimport { spawn } from 'node:child_process';\n${body}\n`);
  return target;
}

function start(files: string[], env: NodeJS.ProcessEnv = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^MYCO_(TEST|PARITY)_|^GITHUB_STEP_SUMMARY$/.test(name)));
  const child = spawn('node', ['scripts/run-tests.ts', ...files], {
    cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...inherited, TMPDIR: temp, TEMP: temp, TMP: temp, MYCO_PREPARED_REPO: fs.realpathSync(REPO), MYCO_TEST_REPORT_DIR: path.join(dir, 'reports'), MYCO_TEST_JOBS: '2', ...env },
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text: string) => { output += text; });
  return { child, done: new Promise<{ status: number | null; output: string }>((resolve) => child.on('close', (status) => resolve({ status, output }))) };
}
const run = (files: string[], env?: NodeJS.ProcessEnv) => start(files, env).done;

test('one failing file fails the run, and the end of the output names it without its secrets', async () => {
  const good = file('good.test.ts', "test('good', () => {});");
  const bad = file('bad.test.ts', "test('bad', () => { throw new Error('refused --token=s3cr3tvalue123'); });");
  const { status, output } = await run([good, bad]);
  expect(status).toBe(1);
  expect(output.slice(output.lastIndexOf('FAILED '))).toMatch(/bad\.test\.ts[\s\S]*\(fail\) bad/);
  expect(output).toContain('1 files passed, 1 failed');
  expect(output).not.toContain('s3cr3tvalue123');
});

test.skipIf(process.platform === 'win32').each([
  ['no test ran', 'console.error("Ran 0 tests across 1 file. [1.00ms]")'],
  ['a failure was printed', 'console.error("(fail) lost [1.00ms]\\nRan 1 test across 1 file. [1.00ms]")'],
  ['a file did not load', 'console.error("# Unhandled error between tests\\n 1 error\\nRan 1 test across 1 file. [1.00ms]")'],
])('Bun ending with 0 is no pass when %s', async (_name, says) => {
  const bun = path.join(dir, 'bun');
  fs.writeFileSync(bun, `#!/usr/bin/env node\nif (process.argv[2] === '--version') console.log('0.0.0'); else ${says};\n`, { mode: 0o755 });
  expect((await run([file('any.test.ts', '')], { MYCO_TEST_BUN: bun })).status).toBe(1);
});

test('a test named wrongly, or no worker to run it, fails the run instead of leaving it out', async () => {
  const { status, output } = await run([file('here.test.ts', "test('runs', () => {});"), path.join(dir, 'gone.test.ts')]);
  expect(status).toBe(1);
  expect(output).toContain('No such test');
  expect((await run([file('here.test.ts', "test('runs', () => {});")], { MYCO_TEST_JOBS: '0' })).status).toBe(1);
});

test('a lost connection runs the file once more; the same fault again, or another error beside it, fails it', async () => {
  const body = (always: boolean, beside = '') => `${beside}test('connects', () => {
    const seen = ${JSON.stringify(path.join(dir, `seen-${always}${beside.length}`))};
    if (${always} || !fs.existsSync(seen)) { fs.writeFileSync(seen, ''); throw new TypeError('Unable to connect'); }
  });`;
  expect((await run([file('once.test.ts', body(false))])).status).toBe(0);
  expect((await run([file('always.test.ts', body(true))])).status).toBe(1);
  const pageGone = `test('page', () => { if (!fs.existsSync(${JSON.stringify(path.join(dir, 'page'))})) { fs.writeFileSync(${JSON.stringify(path.join(dir, 'page'))}, ''); throw new Error('the page is gone'); } });\n`;
  expect((await run([file('beside.test.ts', body(false, pageGone))])).status).toBe(1);
});

test('a file that never ends is stopped at its limit with what it started, and the others still run', async () => {
  const pids = path.join(dir, 'pids');
  const stuck = file('stuck.test.ts', `test('stuck', async () => {
    const child = spawn('sleep', ['300'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pids)}, process.pid + ' ' + child.pid);
    await new Promise(() => {});
  }, 300_000);`);
  const { status, output } = await run([stuck, file('good.test.ts', "test('good', () => {});")], { MYCO_TEST_FILE_LIMIT_MS: '6000' });
  expect(status).toBe(1);
  expect(output).toMatch(/FAILED \S*stuck\.test\.ts \(still running after 6 s\)/);
  expect(output).toMatch(/passed [\d.]+ s {2}\S*good\.test\.ts/);
  for (const pid of fs.readFileSync(pids, 'utf8').split(' ').map(Number)) expect(alive(pid)).toBe(false);
});

test.skipIf(process.platform === 'win32')('a process a test left holding the output ends with its file', async () => {
  const pid = path.join(dir, 'pid');
  const left = file('left.test.ts', `test('leaves one', () => {
    const child = spawn('sleep', ['300'], { stdio: 'inherit' });
    child.unref();
    fs.writeFileSync(${JSON.stringify(pid)}, String(child.pid));
  });`);
  expect((await run([left])).status).toBe(0);
  expect(alive(Number(fs.readFileSync(pid, 'utf8')))).toBe(false);
});

test.skipIf(process.platform === 'win32')('a stopped run ends the file it was running and leaves no temp folder', async () => {
  const pid = path.join(dir, 'pid');
  const { child, done } = start([file('long.test.ts', `test('long', async () => { fs.writeFileSync(${JSON.stringify(pid)}, String(process.pid)); await new Promise(() => {}); }, 300_000);`)]);
  while (!fs.existsSync(pid) || fs.readFileSync(pid, 'utf8') === '') await Bun.sleep(50);
  child.kill('SIGTERM');
  expect((await done).status).toBe(143);
  while (alive(Number(fs.readFileSync(pid, 'utf8')))) await Bun.sleep(50); // The kill is sent before the run ends, and takes a moment.
  expect(fs.readdirSync(temp)).toEqual([]);
});

test('each file has a home of its own inside the run, and a temp folder left outside fails a CI run', async () => {
  const names = ['HOME', 'MYCO_HOME', 'MYCO_TEAM_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'TMPDIR'];
  const says = (name: string) => file(`${name}.test.ts`, `test('home', () => {
    fs.writeFileSync(${JSON.stringify(path.join(dir, `${name}.json`))}, JSON.stringify(${JSON.stringify(names)}.map((key) => process.env[key])));
  });`);
  expect((await run([says('one'), says('two')])).status).toBe(0);
  const [one, two]: string[][] = ['one', 'two'].map((name) => JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
  for (const value of [...one!, ...two!]) expect(value.startsWith(path.join(temp, 'mt-'))).toBe(true);
  expect(one![0]).not.toBe(two![0]);

  const leak = file('leak.test.ts', `test('leaks', () => { fs.mkdirSync(${JSON.stringify(path.join(temp, 'myco-left'))}); });`);
  expect((await run([leak], { MYCO_TEST_STRICT_TEMP: '1' })).status).toBe(1);
});

test('the parts of a run cover every file once, whatever times were recorded', async () => {
  const files = ['a', 'b', 'c', 'd', 'e'].map((name) => file(`${name}.test.ts`, "test('runs', () => {});"));
  const parts = await Promise.all([1, 2].map((part) => run(files, { MYCO_TEST_SHARD: `${part}/2`, MYCO_TEST_REPORT_DIR: path.join(dir, `reports-${part}`) })));
  const ran = parts.flatMap(({ output }) => [...output.matchAll(/passed [\d.]+ s {2}\S*\/(\w)\.test\.ts/g)].map((match) => match[1]!));
  expect(ran.sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
});
