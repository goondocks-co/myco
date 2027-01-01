/** Compiled with each Windows target and run only by the artifact jobs on disposable CI machines. */
import '../packages/myco/src/entries/windows-service.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dlopen, ptr } from 'bun:ffi';
import { spawn, spawnSync } from '@goondocks/myco-shared/child-process';
import { defaultSpec, installService, platformRunner, serviceOutput, servicePaths, ServiceUnread, uninstallService } from '@myco/server/service.js';
import { readWindowsAction } from '@myco/runtime/windows-task.js';
import { assetName, resolveTargetTriple } from '@myco/upgrade/release-assets.js';
import { runnerProgramVersion } from '@myco/runner/program.js';
import { createRunnerUpdateController, readRunnerUpdateState } from '@myco/runner/update.js';
import { writeInstallMarker, versionBinaryPath } from '@myco/install/managed-binary.js';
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

const SERVICE_ASKS = 3;
/** Windows that did not say what it holds has changed nothing, and a busy machine can be slow to say, so it is asked again, as an update asks it. */
async function answered<T>(step: () => T): Promise<T> {
  for (let asked = 1; ; asked++) {
    try { return step(); } catch (error) { if (!(error instanceof ServiceUnread) || asked === SERVICE_ASKS) throw error; }
    await sleep(500);
  }
}

async function fixture() {
  const home = process.env.MYCO_HOME!;
  console.log('service console output');
  process.stdout.write('service stream output\n');
  console.error('service console error');
  process.stderr.write('service stream error\n');
  const mode = path.join(home, 'fault');
  const fault = fs.existsSync(mode) ? fs.readFileSync(mode, 'utf8') : '';
  if (fault === 'uncaught') setImmediate(() => { throw new Error('uncaught service error'); });
  if (fault === 'rejection') void Promise.reject(new Error('unhandled service rejection'));
  if (fault === 'uncaught' || fault === 'rejection') return sleep(30_000);
  if (fault === 'crash') {
    const STATUS_ACCESS_VIOLATION = -1073741819;
    api.RaiseException(STATUS_ACCESS_VIOLATION, 0, 0, 0n);
    throw new Error('native exception returned');
  }
  await pipedHook(fs.readFileSync(path.join(home, 'program'), 'utf8'), home);
  console.log('detached hook replied');
  const child = spawn(process.execPath, ['wait'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(home, 'pids'), JSON.stringify([process.pid, child.pid]));
  await sleep(120_000);
}

async function terminal(exe: string, home: string) {
  const attached = new Uint32Array(128);
  const count = () => api.GetConsoleProcessList(ptr(attached), attached.length);
  if (!count()) assert.ok(api.AllocConsole());
  const env = isolatedEnv(home);
  const version = spawnSync(exe, ['--version'], { cwd: home, env, encoding: 'utf8' });
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);
  assert.equal(spawnSync(exe, ['--version'], { cwd: home, env, stdio: 'inherit' }).status, 0);
  await pipedHook(exe, home, pid => attached.subarray(0, count()).includes(pid));
}

const isolatedEnv = (home: string) => ({ ...process.env, HOME: home, USERPROFILE: home, MYCO_HOME: home, LOCALAPPDATA: home });

async function pipedHook(exe: string, home: string, attached?: (pid: number) => boolean) {
  const env = isolatedEnv(home);
  const hook = spawn(exe, ['hook', 'pre-tool-use', '--symbiont', 'copilot', '--credential', 'registry'], { cwd: home, env, stdio: 'pipe' });
  let out = '', err = '';
  hook.stdout.on('data', chunk => { out += chunk; });
  hook.stderr.on('data', chunk => { err += chunk; });
  const closed = new Promise(resolve => hook.once('close', resolve));
  try {
    if (attached) await until(() => attached(hook.pid!), 'hook did not share the terminal');
    hook.stdin.end('{');
    assert.equal(await closed, 0);
    assert.deepEqual(JSON.parse(out), {});
    assert.match(err, /valid JSON/);
  } finally { if (hook.exitCode === null) hook.kill(); }
}

const current = '2.0.0-alpha.1';

async function checkGuardian(spec: ReturnType<typeof defaultSpec>, serverUrl: string, candidate: string) {
  const { home, binaryPath } = spec;
  const next = '2.0.0-alpha.2';
  writeInstallMarker(home, { channel: 'alpha', source: 'curl', bin: binaryPath });
  const updater = createRunnerUpdateController({
    home, binaryPath, serverUrl, currentVersion: current, localAppData: home, serviceSpec: spec, log: console.log,
    deps: {
      fetch: Object.assign(async () => Response.json([{ tag_name: 'myco/v' + next, prerelease: true, assets: [
        { name: assetName(resolveTargetTriple()), browser_download_url: 'https://example.invalid/program' },
        { name: 'SHA256SUMS', browser_download_url: 'https://example.invalid/sums' },
      ] }]), { preconnect() {} }),
      stage: async () => {
        const staged = versionBinaryPath(home, 'win32', next, home);
        fs.mkdirSync(path.dirname(staged), { recursive: true });
        fs.copyFileSync(candidate, staged);
        return { version: next, versionDir: path.dirname(staged) };
      },
      installGuardian: () => ({ loaded: true, running: true, unitFile: 'fixture', changed: true }),
    },
  });
  updater.queueManual();
  assert.equal(await updater.idle(), 'restart', updater.statusPayload().lastResult?.reason);
  assert.equal(runnerProgramVersion(readRunnerUpdateState(home).guardian!.binaryPath), current);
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
  const expectExit = (code: number) => until(() => platformRunner('powershell.exe', ['-NoProfile', '-Command',
    "(Get-ScheduledTaskInfo -TaskName '" + task + "').LastTaskResult"]).stdout?.trim() === String(code), 'expected task exit ' + code);
  const launch = async () => {
    const outcome = await answered(() => installService(spec));
    assert.ok(outcome.loaded, outcome.detail);
    const xml = serviceOutput(platformRunner('schtasks', ['/Query', '/TN', task, '/XML']));
    assert.equal(readWindowsAction(xml)?.home, home);
    assert.match(xml, /<LogonTrigger>\s*<UserId>/, 'a task for any logon needs an administrator');
    assert.match(xml, /<SecurityDescriptor>[^<]*S-1-5-21-/, 'the person must be able to replace the task');
  };
  try {
    await terminal(exe, home);
    const missing = fs.mkdtempSync(path.join(home, 'missing-logs-'));
    const refuse = () => spawnSync(exe, ['service-run', '--home', missing, '--', ...spec.unit.args], { cwd: missing, env: isolatedEnv(missing) });
    assert.equal(refuse().status, 1, 'a missing log directory must refuse the start');
    fs.mkdirSync(path.join(missing, 'logs', path.basename(paths.outLog)), { recursive: true });
    assert.equal(refuse().status, 1);
    assert.match(read(path.join(missing, 'logs', path.basename(paths.errLog))), /Cannot redirect stdout/);
    await launch();
    await until(() => read(paths.errLog).includes('not registered'), 'built runner did not report its refusal');
    assert.match(read(paths.outLog), /runner starting .*console detached/);
    await expectExit(2);
    await answered(() => uninstallService(spec));

    spec.binaryPath = path.join(home, 'myco.exe');
    fs.copyFileSync(process.execPath, spec.binaryPath);
    fs.writeFileSync(path.join(home, 'program'), exe);
    await launch();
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
    assert.match(read(paths.outLog), /detached hook replied/);
    await checkGuardian(spec, url, exe);
    const fault = path.join(home, 'fault');
    for (const [mode, diagnostic] of [['uncaught', 'uncaught service error'], ['rejection', 'unhandled service rejection']] as const) {
      const offset = read(paths.errLog).length;
      fs.writeFileSync(fault, mode);
      await launch();
      await until(() => read(paths.errLog).slice(offset).includes(diagnostic), diagnostic + ' missing from error log');
      await expectExit(1);
    }
    const offset = read(paths.errLog).length;
    fs.writeFileSync(fault, 'crash');
    await launch();
    await until(() => /panic|segmentation fault|access violation/i.test(read(paths.errLog).slice(offset)), 'native crash report missing');
    assert.match(read(paths.outLog), /console detached[\s\S]*service console output\s+service stream output/);
    assert.match(read(paths.errLog), /not registered[\s\S]*service console error\s+service stream error/);
  } finally {
    await answered(() => uninstallService(spec));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}

if (process.argv[2] === '--version') console.log(current);
else if (process.argv[2] === 'wait') await sleep(120_000);
else if (process.argv[2] === 'runner') await fixture();
else await contract();
