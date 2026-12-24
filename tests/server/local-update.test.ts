import fs from 'node:fs';
import { readWindowsAction } from '@myco/runtime/windows-task.js';
import { expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { shellBinary } from '../helpers/runner-update.js';
import { installedServiceProgram, installService, stopService, servicePaths, serviceOutput } from '@myco/server/service.js';
import { updateLocalService } from '@myco/server/local-update.js';
import { LocalVolume } from '@myco/server/local-volume.js';
import { startLocalService } from '@myco/server/local-lifecycle.js';
import { fixture, installLocalLifecycle } from './fixtures/local-lifecycle.js';
installLocalLifecycle();

it('admits a native update before stopping and proves serving after completion', async () => {
  const f = fixture();
  installService(f.spec, f.deps.service);
  const backup = new LocalVolume(f.paths).reading(async () => {
    await expect(updateLocalService(f.home, f.deps)).rejects.toThrow('refused before stopping');
    expect(f.platform.running.has(f.spec.unit.label)).toBe(true);
  });
  await backup;
  const sqlite = new Database(f.paths.databasePath);
  try {
    sqlite.query("UPDATE schema_meta SET value = '101' WHERE key = 'version'").run();
    await expect(updateLocalService(f.home, f.deps)).rejects.toThrow('thin_learning_stepping_stone_required');
    expect(f.platform.running.has(f.spec.unit.label)).toBe(true);
  } finally {
    sqlite.query("UPDATE schema_meta SET value = ? WHERE key = 'version'").run(String(SERVER_SCHEMA_VERSION));
    sqlite.close();
  }
  await updateLocalService(f.home, f.deps);
  expect(f.platform.running.has(f.spec.unit.label)).toBe(true);
});

it.skipIf(process.platform === 'win32')('restores the previous service after a migration failure leaves its schema unchanged', async () => {
  const f = fixture(true, 'myco', { through: SERVER_SCHEMA_VERSION - 1 });
  const sqlite = new Database(f.paths.databasePath);
  sqlite.exec('PRAGMA journal_mode = WAL');
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    const release = '2.0.0';
    shellBinary(f.spec.binaryPath, release);
    installService(f.spec, f.deps.service);
    const deps = { ...f.deps, binaryPath: f.home + '/myco',
      fetchImpl: Object.assign(async () => Response.json({ ok: true, release }), { preconnect() {} }) };
    shellBinary(deps.binaryPath, '2.1.0');
    await expect(updateLocalService(f.home, deps)).rejects.toThrow('the previous service is answering again');
    expect(installedServiceProgram(f.spec, deps.service)).toBe(f.spec.binaryPath);
    expect(f.platform.running.has(f.spec.unit.label)).toBe(true);
  } finally { sqlite.exec('ROLLBACK'); sqlite.close(); }
});

it.skipIf(process.platform === 'win32')('leaves recovery pending if the answering release differs from the registered program', async () => {
  const f = fixture();
  shellBinary(f.spec.binaryPath, '2.0.0');
  installService(f.spec, f.deps.service);
  const deps = { ...f.deps, fetchImpl: Object.assign(async () => Response.json({ ok: true, release: '2.0.1' }), { preconnect() {} }) };
  await expect(updateLocalService(f.home, { ...deps, service: { platform: 'darwin', runner(command, args) {
    const result = f.platform.runner(command, args);
    if (args[0] === 'unload') throw new Error('update interrupted');
    return result;
  } } })).rejects.toThrow('No proven previous program');
  expect(f.platform.running.has(f.spec.unit.label)).toBe(false);
});

it('waits for the listener owned by the service and names registration separately', async () => {
  const f = fixture();
  const messages: string[] = [];
  let clock = 0;
  const deps = { ...f.deps, log: (line: string) => messages.push(line), now: () => clock, sleep: async (ms: number) => { clock += ms; },
    fetchImpl: Object.assign(async () => new Response('', { status: 503 }), { preconnect() {} }) };
  await expect(startLocalService(f.spec, 'http://127.0.0.1:8787', deps, 'install')).rejects.toThrow('did not answer');
  expect(messages).toContain('Deployment service registered; waiting for its listener.');
  await startLocalService(f.spec, 'http://127.0.0.1:8787', f.deps);
  const runner = f.platform.runner;
  await expect(startLocalService(f.spec, 'http://127.0.0.1:8787', { ...deps, fetchImpl: f.deps.fetchImpl,
    service: { platform: 'darwin', runner: (command, args) => {
      const result = runner(command, args);
      return { ...result, stdout: result.stdout?.replace(String(process.pid), String(process.pid + 1)) };
    } },
  })).rejects.toThrow('did not answer');
}, 60_000);

it('names forward recovery when a stopped update has advanced the schema', async () => {
  const f = fixture();
  installService(f.spec, f.deps.service);
  const runner = f.platform.runner;
  await expect(updateLocalService(f.home, { ...f.deps, service: { platform: 'darwin', runner: (command, args) => {
    const result = runner(command, args);
    if (args[0] === 'unload') {
      const sqlite = new Database(f.paths.databasePath);
      try { sqlite.query("UPDATE schema_meta SET value = ? WHERE key = 'version'").run(String(SERVER_SCHEMA_VERSION + 1)); }
      finally { sqlite.close(); }
      throw new Error('update interrupted');
    }
    return result;
  } } })).rejects.toThrow('schema advanced');
  expect(f.platform.running.has(f.spec.unit.label)).toBe(false);
});

it('reports a completed schema update and an unanswered service without suggesting data recovery', async () => {
  const f = fixture(true, 'myco', { through: SERVER_SCHEMA_VERSION - 1 });
  installService(f.spec, f.deps.service);
  let clock = 0;
  const failure = await updateLocalService(f.home, { ...f.deps,
    now: () => clock, sleep: async ms => { clock += ms; },
    fetchImpl: Object.assign(async () => new Response('', { status: 503 }), { preconnect() {} }),
  }).catch(error => error);
  expect(failure.message).toContain('schema advanced');
  expect(failure.message).toContain(servicePaths(f.spec, 'darwin').errLog);
  expect(failure.message).toContain('When a fixed release is published, run myco server update --target local');
  expect(failure.message).not.toContain('restore');
  expect(failure.message).not.toContain('artifact');
});

it('keeps the selected Windows program after migration and resumes an interrupted task change on retry', async () => {
  const f = fixture(true, 'myco', { through: SERVER_SCHEMA_VERSION - 1 });
  const name = f.spec.unit.unitName;
  const paths = servicePaths(f.spec, 'win32');
  fs.mkdirSync(paths.logDir, { recursive: true });
  fs.mkdirSync(f.root + '/.myco', { recursive: true });
  const legacy = '<Task xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Actions><Exec><Command>cmd.exe</Command>' +
    '<Arguments>/c "set "PATH=/bin;%PATH%" &amp;&amp; set "MYCO_HOME=' + f.home + '" &amp;&amp; "' + f.spec.binaryPath +
    '" server run --target local &gt;&gt; /logs/out 2&gt;&gt; /logs/err"</Arguments></Exec></Actions></Task>';
  fs.writeFileSync(paths.unitFile, legacy);
  f.platform.runner('schtasks', ['/Create', '/TN', name, '/XML', paths.unitFile]);
  f.platform.runner('schtasks', ['/Run', '/TN', name]);
  const registered = () => readWindowsAction(serviceOutput(f.platform.runner('schtasks', ['/Query', '/TN', name, '/XML'])));
  let refuse = true;
  const deps = { ...f.deps, service: { platform: 'win32' as const, runner: (command: string, args: readonly string[]) => {
    if (refuse && args[0] === '/Run') { refuse = false; return { status: 1 }; }
    return f.platform.runner(command, args);
  } } };
  await expect(updateLocalService(f.home, deps)).rejects.toThrow('schema advanced');
  const selected = registered();
  expect(selected).toMatchObject({ legacy: false, role: 'server' });
  stopService(f.spec, { ...deps.service, saveTask: () => {} });
  expect(registered()).toBeNull();
  await updateLocalService(f.home, deps);
  expect(fs.existsSync(paths.unitFile + '.previous')).toBe(false);
  expect(registered()).toEqual(selected);
  expect(f.platform.running.has(name)).toBe(true);
});
