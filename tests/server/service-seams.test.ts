import { readWindowsAction, writeWindowsAction } from '@myco/runtime/windows-task.js';
import { describe, expect, it } from 'bun:test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { recordingPlatform } from '../helpers/fake-service-manager.js';
import { defaultSpec, completeServerTaskUpdate, installService, pauseForServerUpdate, startService, stopService, uninstallService, renderUnit, SERVER_UNIT, servicePathEnv, servicePaths, type ServiceRunner } from '@myco/server/service.js';

describe('native service specification seam', () => {
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    it(`keeps the production default specification unchanged on ${platform}`, () => {
      const home = '/service-fixture/user';
      const binaryPath = '/service-fixture/bin/myco';
      expect(defaultSpec(binaryPath, home, platform)).toEqual({
        unit: SERVER_UNIT, binaryPath, home,
        pathEnv: servicePathEnv(binaryPath, home, platform),
        logDir: path.join(home, '.myco', 'logs'), env: {},
      });
    });

    it(`carries an explicitly supplied Myco home through the rendered ${platform} unit`, () => {
      const mycoHome = '/service-fixture/isolated-myco';
      const spec = defaultSpec('/service-fixture/bin/myco', '/service-fixture/user', platform, mycoHome);
      expect(spec.env).toEqual({ MYCO_HOME: mycoHome });
      expect(spec.logDir).toBe(path.join(mycoHome, 'logs'));
      const unit = renderUnit(spec, servicePaths(spec, platform), platform);
      if (platform === 'win32') {
        expect(readWindowsAction(unit)).toMatchObject({ role: 'server', home: mycoHome, legacy: false });
        return;
      }
      expect(unit).toContain('MYCO_HOME');
      expect(unit).toContain(mycoHome);
      expect(unit).toContain(path.join(mycoHome, 'logs', 'server.error.log'));
    });
  }
});

for (const target of ['darwin', 'linux', 'win32'] as const) for (const legacy of [false, true]) it(`enforces ${target} ownership and recovers its missing ${legacy ? 'legacy' : 'explicit-home'} unit`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-service-owner-'));
  const platform = recordingPlatform();
  const owningHome = legacy ? path.join(root, '.myco') : path.join(root, 'owner');
  const owner = defaultSpec(path.join(root, 'myco'), root, target, legacy ? undefined : owningHome);
  const other = defaultSpec(owner.binaryPath, root, target, path.join(root, 'other'));
  const name = target === 'darwin' ? owner.unit.label : owner.unit.unitName;
  let registered = '';
  let readFailure: Error | undefined;
  const options = { platform: target, runner: (command: string, args: readonly string[]) => {
    const read = (command === 'launchctl' && args[0] === 'print') || args.includes('--property=LoadState,Environment') || args.includes('/XML') && args[0] === '/Query';
    if (read && platform.loaded.has(name) && readFailure !== undefined) return { status: null, error: readFailure };
    if (read && platform.loaded.has(name) && target !== 'win32') return { status: 0, stdout: registered };
    return platform.runner(command, args);
  } };
  try {
    installService(owner, options);
    registered = target === 'darwin' ? `gui/501/${name} = {\n environment = {\n${legacy ? '' : `MYCO_HOME => ${owningHome}\n`}}\n}`
      : `LoadState=loaded\nEnvironment=${legacy ? '' : `MYCO_HOME=${owningHome}`}`;
    for (const mutate of [installService, startService, stopService, uninstallService]) {
      expect(() => mutate(other, options)).toThrow(`owning home: ${owningHome}`);
    }
    fs.rmSync(servicePaths(owner, target).unitFile);
    expect(() => installService(other, options)).toThrow(`owning home: ${owningHome}`);
    expect(() => uninstallService(other, options)).toThrow(target === 'win32' ? `set "MYCO_HOME=${owningHome}" &&` : `MYCO_HOME=${owningHome}`);
    expect(uninstallService(owner, options).removed).toBe(true);
    expect(platform.loaded.has(name)).toBe(false);
    installService(owner, options);
    fs.rmSync(servicePaths(owner, target).unitFile);
    expect(installService(owner, options).running).toBe(true);
    expect(platform.running.has(name)).toBe(true);
    fs.rmSync(servicePaths(owner, target).unitFile);
    if (target === 'linux') {
      platform.loaded.delete(name);
      expect(() => installService(owner, options)).toThrow('stop it with systemctl --user stop myco-server.service before retrying');
      expect(platform.running.has(name)).toBe(true);
      platform.loaded.add(name);
    }
    readFailure = new Error('registration query timed out');
    expect(() => installService(owner, options)).toThrow('ownership could not be read (registration query timed out)');
    try { installService(owner, options); } catch (error) {
      expect(String(error)).not.toContain('repair access');
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('recognizes a command-processor service only with unambiguous ownership', () => {
  const task = (home: string) => '<Task xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Actions><Exec><Command>cmd.exe</Command><Arguments>/c "set "PATH=C:\\bin;%PATH%" &amp;&amp; ' +
    home + '"C:\\bin\\myco.exe" server run --target local &gt;&gt; "C:\\logs\\out" 2&gt;&gt; "C:\\logs\\err""</Arguments></Exec></Actions></Task>';
  const assignment = 'set "MYCO_HOME=C:\\Users\\Zoë &amp; Co" &amp;&amp; ';
  expect(readWindowsAction(task(assignment))).toMatchObject({ home: 'C:\\Users\\Zoë & Co', role: 'server', legacy: true });
  expect(readWindowsAction(task(''))).toBeNull();
  const home = 'C:\\Users\\owner\\.myco';
  expect(readWindowsAction(task(''), home)).toMatchObject({ home, role: 'server' });
  expect(readWindowsAction(task(assignment.repeat(2)), home)).toBeNull();
  expect(readWindowsAction(task('').replace('server run --target local', 'runner run --server https://host'), home)).toBeNull();
});

it('identifies the rejected Windows service input and how to correct it', () => {
  expect(() => writeWindowsAction('/bin/myco', '/home', '/bin;%PATH%', ['runner', 'run', '--server', 'https://host/path'])).toThrow(/host\/path.*origin/i);
  expect(() => servicePathEnv('/bin/myco', '/home', 'win32', ['/bad;tools'])).toThrow(/bad;tools.*retry/i);
});

it('registers a Windows task for the person alone, so neither install nor update needs an administrator', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-person-'));
  const manager = recordingPlatform();
  let staged = '';
  const spec = defaultSpec(path.join(root, 'myco.exe'), root, 'win32');
  try {
    const service = { platform: 'win32' as const, runner: ((command, args) => {
      if (command.endsWith('whoami.exe')) return { status: 0, stdout: '"pc\\sam","S-1-5-21-1-2-3-1001"' };
      if (args[0] === '/Create') staged = fs.readFileSync(args[args.indexOf('/XML') + 1]!, 'utf16le');
      return manager.runner(command, args);
    }) as ServiceRunner };
    installService(spec, service);
    expect(staged).toContain('<UserId>S-1-5-21-1-2-3-1001</UserId></LogonTrigger>');
    expect(staged).toContain('(A;;FA;;;S-1-5-21-1-2-3-1001)</SecurityDescriptor>');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('keeps a live task when registration or state cannot be read', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-state-'));
  const owner = defaultSpec(path.join(root, 'myco.exe'), root, 'win32');
  const manager = recordingPlatform();
  try {
    installService(owner, { platform: 'win32', runner: manager.runner });
    for (const denyQuery of [false, true]) {
      expect(() => stopService(owner, { platform: 'win32', runner: (command, args) =>
        (denyQuery && args[0] === '/Query') || command === 'powershell.exe' ? { status: 5 } : manager.runner(command, args),
      })).toThrow(/myco-server.*5.*schtasks \/Query/);
      expect(manager.running.has(owner.unit.unitName)).toBe(true);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('ends, replaces and pauses a Windows service while its minute trigger fires between any two steps', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-minute-'));
  const manager = recordingPlatform();
  const spec = defaultSpec(path.join(root, 'myco.exe'), root, 'win32');
  const name = spec.unit.unitName;
  let program = '', denyDelete = false;
  const registered = () => Buffer.from(manager.runner('schtasks', ['/Query', '/TN', name, '/XML']).stdoutBytes ?? []).toString('utf16le');
  const minute = () => { if (manager.enabled.has(name) && !manager.running.has(name) && registered().includes('<Repetition>')) manager.runner('schtasks', ['/Run', '/TN', name]); };
  const service = { platform: 'win32' as const, runner: ((command, args) => {
    minute();
    if (denyDelete && args[0] === '/Delete') return { status: 1, stderr: 'Access is denied.' };
    const idle = !manager.running.has(name);
    const result = manager.runner(command, args);
    minute();
    if (idle && manager.running.has(name)) program = registered();
    return result;
  }) as ServiceRunner };
  try {
    installService(spec, service);
    manager.running.delete(name);
    pauseForServerUpdate(spec, { ...service, published: () => {} });
    expect(manager.running.has(name)).toBe(false);
    manager.runner('schtasks', ['/Run', '/TN', name]);
    completeServerTaskUpdate(spec, service);
    expect(registered()).toContain('<Repetition>');
    const next = defaultSpec(path.join(root, 'next', 'myco.exe'), root, 'win32');
    expect(installService(next, service)).toMatchObject({ loaded: true, running: true });
    expect(program).toContain(next.binaryPath);
    denyDelete = true;
    expect(() => uninstallService(next, service)).toThrow('Access is denied.');
    expect(manager.running.has(name)).toBe(true);
    denyDelete = false;
    stopService(next, service);
    expect(manager.running.has(name)).toBe(false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('resumes an interrupted server program change only for the staged registration', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-change-'));
  const manager = recordingPlatform();
  const options = { platform: 'win32' as const, runner: manager.runner };
  const owner = defaultSpec(path.join(root, 'myco.exe'), root, 'win32');
  const next = { ...owner, binaryPath: path.join(root, 'next', 'myco.exe') };
  const saved = path.join(root, 'interrupted');
  try {
    const { unitFile } = installService(owner, options);
    stopService(owner, { ...options, saveTask: () => {} });
    const folder = path.dirname(unitFile);
    installService(next, { ...options, runner: (command, args) => {
      const answer = manager.runner(command, args);
      if (args[0] === '/Create') fs.cpSync(folder, saved, { recursive: true, filter: file => !file.endsWith('.lock') });
      return answer;
    } });
    manager.running.clear();
    const oldUnit = fs.readFileSync(path.join(saved, path.basename(unitFile)));
    fs.writeFileSync(unitFile, oldUnit);
    expect(() => startService(next, options)).toThrow('program differs');
    fs.cpSync(saved, folder, { recursive: true });
    expect(startService(next, options).running).toBe(true);
    expect(readWindowsAction(fs.readFileSync(unitFile, 'utf16le'))?.binaryPath).toBe(next.binaryPath);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('retains the installed task and running registration when Windows refuses a replacement', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-owner-'));
  const manager = recordingPlatform();
  const owner = defaultSpec(path.join(root, 'myco.exe'), root, 'win32', path.join(root, 'Zoë &amp; Co'));
  const options = { platform: 'win32' as const, runner: manager.runner };
  try {
    const initial = installService(owner, options);
    expect(initial.running).toBe(true);
    for (const verb of ['/Create', '/Run']) {
      let failed = false;
      const replacement = installService({ ...owner, binaryPath: path.join(root, 'new path', 'myco.exe') }, {
        ...options, runner: (command, args) => {
          if (args[0] !== verb || failed) return manager.runner(command, args);
          failed = true;
          return { status: 1 };
        },
      });
      expect(replacement).toMatchObject({ loaded: false, detail: expect.stringContaining(verb) });
      expect(manager.running.has(owner.unit.unitName)).toBe(true);
      const registered = manager.runner('schtasks', ['/Query', '/TN', owner.unit.unitName, '/XML']);
      for (const bytes of [registered.stdoutBytes!, fs.readFileSync(initial.unitFile)]) {
        expect(readWindowsAction(Buffer.from(bytes).toString('utf16le'))).toMatchObject({ binaryPath: owner.binaryPath, home: owner.env.MYCO_HOME });
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
