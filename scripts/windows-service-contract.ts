/** Compiled with each Windows target and run only by the artifact jobs on disposable CI machines. */
import '../packages/myco/src/entries/windows-service.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dlopen, ptr } from 'bun:ffi';
import { spawn, spawnSync } from '@goondocks/myco-shared/child-process';
import { defaultSpec, installService, platformRunner, serviceOutput, servicePaths, uninstallService } from '@myco/server/service.js';
import { readWindowsAction } from '@myco/runtime/windows-task.js';
import { executorLog } from '@myco/runtime/service-arguments.js';

const { symbols: api } = dlopen('kernel32.dll', {
  GetConsoleProcessList: { args: ['ptr', 'u32'], returns: 'u32' },
  AllocConsole: { args: [], returns: 'i32' },
  RaiseException: { args: ['i32', 'u32', 'u32', 'u64'], returns: 'void' },
});
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition: () => boolean, message: string) {
  const deadline = Date.now() + 30_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(message);
    await sleep(250);
  }
}

async function fixture() {
  const home = process.env.MYCO_HOME!;
  console.log('service console output');
  process.stdout.write('service stream output\n');
  console.error('service console error');
  process.stderr.write('service stream error\n');
  if (fs.existsSync(path.join(home, 'crash'))) {
    const STATUS_ACCESS_VIOLATION = -1073741819;
    api.RaiseException(STATUS_ACCESS_VIOLATION, 0, 0, 0n);
    throw new Error('native exception returned');
  }
  const child = spawn(process.execPath, ['wait'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(home, 'pids'), JSON.stringify([process.pid, child.pid]));
  await sleep(120_000);
}

async function terminal(exe: string, home: string) {
  const attached = new Uint32Array(128);
  const count = () => api.GetConsoleProcessList(ptr(attached), attached.length);
  if (!count()) assert.ok(api.AllocConsole());
  const env = { ...process.env, HOME: home, USERPROFILE: home, MYCO_HOME: home, LOCALAPPDATA: home };
  const version = spawnSync(exe, ['--version'], { cwd: home, env, encoding: 'utf8' });
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);
  const hook = spawn(exe, ['hook', 'pre-tool-use', '--symbiont', 'copilot', '--credential', 'registry'], { cwd: home, env, stdio: 'pipe' });
  let out = '', err = '';
  hook.stdout.on('data', chunk => { out += chunk; });
  hook.stderr.on('data', chunk => { err += chunk; });
  const closed = new Promise(resolve => hook.once('close', resolve));
  try {
    await until(() => attached.subarray(0, count()).includes(hook.pid!), 'hook did not share the terminal');
    hook.stdin.end('{');
    assert.equal(await closed, 0);
    assert.deepEqual(JSON.parse(out), {});
    assert.match(err, /valid JSON/);
  } finally { if (hook.exitCode === null) hook.kill(); }
}

async function contract() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  const exe = path.resolve(process.argv[2]!);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'Myco Zoë & Co '));
  const url = 'https://example.invalid';
  const spec = defaultSpec(exe, home, 'win32', home);
  spec.unit = { ...spec.unit, unitName: 'myco-ci-' + crypto.randomUUID(), restart: 'never',
    args: ['runner', 'run', '--server', url], logName: executorLog('runner', url) };
  const paths = servicePaths(spec);
  const task = spec.unit.unitName;
  const read = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const launch = () => {
    const outcome = installService(spec);
    assert.ok(outcome.loaded, outcome.detail);
    const xml = serviceOutput(platformRunner('schtasks', ['/Query', '/TN', task, '/XML']));
    assert.equal(readWindowsAction(xml)?.home, home);
  };
  try {
    await terminal(exe, home);
    const refused = spawnSync(exe, ['service-run', '--home', home, '--', ...spec.unit.args], { cwd: home });
    assert.equal(refused.status, 1, 'a missing log directory must refuse the start');
    launch();
    await until(() => read(paths.errLog).includes('not registered'), 'built runner did not report its refusal');
    assert.match(read(paths.outLog), /runner starting .*console detached/);
    await until(() => platformRunner('powershell.exe', ['-NoProfile', '-Command',
      "(Get-ScheduledTaskInfo -TaskName '" + task + "').LastTaskResult"]).stdout?.trim() === '2', 'runner failure code lost');
    uninstallService(spec);

    spec.binaryPath = path.join(home, 'myco.exe');
    fs.copyFileSync(process.execPath, spec.binaryPath);
    launch();
    const file = path.join(home, 'pids');
    await until(() => read(file).length > 0, 'service did not start its child');
    const pids: number[] = JSON.parse(read(file));
    const alive = (pid: number) => {
      try { process.kill(pid, 0); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
    };
    assert.ok(pids.every(alive));
    assert.equal(platformRunner('schtasks', ['/End', '/TN', task]).status, 0);
    await until(() => !pids.some(alive), 'task left processes running');
    fs.writeFileSync(path.join(home, 'crash'), '');
    launch();
    await until(() => /panic|segmentation fault|access violation/i.test(read(paths.errLog)), 'native crash report missing');
    assert.match(read(paths.outLog), /console detached[\s\S]*service console output\s+service stream output/);
    assert.match(read(paths.errLog), /not registered[\s\S]*service console error\s+service stream error/);
  } finally {
    uninstallService(spec);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}

if (process.argv[2] === 'wait') await sleep(120_000);
else if (process.argv[2] === 'runner') await fixture();
else await contract();
