#!/usr/bin/env node
// @ts-nocheck
import { spawn } from 'node:child_process';
import { createTestTempRun, finishTestTempRun } from './test-temp-root.ts';
import { sandboxTestHome } from './test-environment.ts';
import { registerTestProcess, stopTestProcessGroup } from './test-process-tree.ts';

const run = createTestTempRun();
let child;
function stopTree(signal: any) {
  if (!child?.pid) return;
  stopTestProcessGroup(child.pid, signal);
}
process.on('exit', () => finishTestTempRun(run, () => stopTree('SIGKILL')));
sandboxTestHome(run.root);
const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error('A test command is required');
child = spawn(command, args, { env: process.env, stdio: 'inherit', detached: process.platform !== 'win32' });
if (child.pid) registerTestProcess(child, run.root);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    stopTree(signal);
    setTimeout(() => stopTree('SIGKILL'), 1000).unref();
  });
}
child.on('error', (error: any) => { throw error; });
child.on('exit', (code: any, signal: any) => {
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143);
});
