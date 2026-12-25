import { runnerProgramVersion } from '@myco/runner/program.js';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { peekLocalPaths } from '@myco/server/local.js';
import { localServiceSpec } from '@myco/server/local-lifecycle.js';
import { servicePaths, serviceOutput } from '@myco/server/service.js';
import { readWindowsAction } from '@myco/runtime/windows-task.js';
import { operateServer } from '@myco/upgrade/server-operator.js';
import { runServerProgram } from '@myco/upgrade/server-program.js';
import { setPluginVersion } from '@myco/version.js';
import { nativeServicePlatform } from '../../helpers/native-service-platform.js';

const home = process.env.MYCO_HOME!;
const userHome = path.dirname(home);
const spec = localServiceSpec(home, { userHome });
const platform = nativeServicePlatform(peekLocalPaths(home), spec);
const task = spec.unit.unitName;
const phase = path.join(home, 'service-state');
const state = fs.existsSync(phase) ? fs.readFileSync(phase, 'utf8') : 'old';
const interrupt = (point: string, next = 'live') => {
  if (state !== 'interrupt-' + point) return;
  fs.writeFileSync(phase, next);
  process.kill(process.pid, 'SIGKILL');
};
if (state !== 'stopped' && state !== 'down' && state !== 'interrupt-confirmed') {
  platform.runner('schtasks', ['/Create', '/TN', task, '/XML', servicePaths(spec, 'win32').unitFile]);
  platform.runner('schtasks', ['/Run', '/TN', task]);
}
let blocker: Database | undefined;
const runner = (command: string, args: readonly string[]) => {
  if (args[0] === '/Create') interrupt('intent');
  if (args[0] === '/End') interrupt('switch');
  if (args[0] === '/Run') interrupt('migrated', 'down');
  const result = platform.runner(command, args);
  if (args[0] === '/End') interrupt('stop', 'down');
  if (args[0] === '/Run') interrupt('running');
  if (args[0] === '/End' && state === 'old') {
    fs.writeFileSync(phase, 'stopped');
    process.kill(process.pid, 'SIGKILL');
  }
  if (args[0] === '/End' && state === 'blocked' && !blocker) {
    blocker = new Database(peekLocalPaths(home).databasePath);
    blocker.exec('BEGIN IMMEDIATE');
  }
  if (args[0] === '/Run') blocker?.close();
  if (args[0] === '/Run') fs.writeFileSync(phase, 'new');
  return result;
};
let answered = false;
const fetchImpl = Object.assign(async () => {
  if (state === 'interrupt-reserve') {
    using db = new Database(peekLocalPaths(home).databasePath);
    if (db.query("SELECT 1 FROM server_update_requests WHERE state='accepted'").get()) interrupt('reserve');
  }
  const xml = serviceOutput(runner('schtasks', ['/Query', '/TN', task, '/XML']));
  const program = readWindowsAction(xml)?.binaryPath;
  if (!program) throw new Error('Missing task');
  if (fs.existsSync(phase) && fs.readFileSync(phase, 'utf8') === 'new') {
    if (answered) interrupt('confirmed');
    answered = true;
  }
  const slot = path.basename(path.dirname(program));
  return Response.json({ ok: true, release: state === 'stopped' ? '2.0.0' : slot === 'bin' ? runnerProgramVersion(program) : slot });
}, { preconnect() {} });
setPluginVersion(path.basename(path.dirname(process.argv[2]!)));
try {
  const options = { mycoHome: home, report: console.log, settings: async () => { if (fs.existsSync(phase) && fs.readFileSync(phase, 'utf8') === 'new') interrupt('published'); return {}; },
    local: { userHome, binaryPath: process.argv[2], native: { library: null, vec0: null }, service: { platform: 'win32' as const, runner }, fetchImpl } };
  if (process.argv.includes('replace')) await operateServer({ ...options, replacement: process.argv.at(-1)! }, 'manual');
  else if (process.argv.includes('recover')) await operateServer(options, 'recover');
  else await runServerProgram(options, process.argv.at(-1)!);
} finally { platform.dispose(); }
