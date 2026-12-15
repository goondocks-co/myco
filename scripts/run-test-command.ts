#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createTestTempRun, finishTestTempRun } from './test-temp-root.ts';
import { sandboxTestHome } from './test-environment.ts';
import { registerTestProcess, stopTestProcessGroup } from './test-process-tree.ts';

const run = createTestTempRun();
let child: import('node:child_process').ChildProcess | undefined;
function stopTree(signal: NodeJS.Signals) {
  if (!child?.pid) return;
  stopTestProcessGroup(child.pid, signal);
}
process.on('exit', () => finishTestTempRun(run, () => stopTree('SIGKILL')));
sandboxTestHome(run.root);
const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error('A test command is required');
child = spawn(command, args, { env: process.env, stdio: 'inherit', detached: process.platform !== 'win32' });
if (child.pid) registerTestProcess(child, run.root);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    stopTree(signal);
    setTimeout(() => stopTree('SIGKILL'), 1000).unref();
  });
}
child.on('error', (error) => { throw error; });
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143);
});
