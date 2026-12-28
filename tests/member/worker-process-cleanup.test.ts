import { readTestProcessGroupId } from '../../scripts/test-process-tree.ts';
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { driverFor } from '@myco/runner/drivers/registry.js';
import { HARNESSES, offerable } from '@myco/runner/harnesses.js';
import { STOP_GRACE_MS } from '@myco/runner/process-group.js';
import type { RunEvent } from '@myco/runner/events.js';
import { processAlive } from '../support/process-alive.js';

const BOUND_MS = STOP_GRACE_MS * 3;

async function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('process cleanup exceeded its bound')), BOUND_MS); })]);
  } finally { clearTimeout(timer); }
}

const alive = (pid: number): boolean => processAlive(pid);

function fixture(id: string, leaveLeader: boolean, detachedHelper = false): { dir: string; bin: string; pids: () => number[]; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'myco-process-owner-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const pidFile = join(dir, 'pids.json');
  const helperReady = join(dir, 'helper.pid');
  const helper = `const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.writeFileSync(${JSON.stringify(`${helperReady}.tmp`)}, String(process.pid)); fs.renameSync(${JSON.stringify(`${helperReady}.tmp`)}, ${JSON.stringify(helperReady)}); setInterval(() => {}, 1000);`;
  const script = join(dir, 'harness.cjs');
  writeFileSync(script, `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
process.on('SIGTERM', () => {});
const helper = spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], { stdio: ['ignore', 'inherit', 'inherit'], detached: ${JSON.stringify(detachedHelper)} });
const ready = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(helperReady)})) return;
  clearInterval(ready);
  fs.writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, JSON.stringify([process.pid, helper.pid]));
  fs.renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});
  if (${JSON.stringify(id)} === 'claude-code') console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fixture_session' }));
  else if (${JSON.stringify(id)} === 'codex') console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fixture_session' }));
  if (${JSON.stringify(leaveLeader)}) process.exit(0);
}, 10);
if (!${JSON.stringify(leaveLeader)}) {
  setInterval(() => {}, 1000);
  let held = '';
  process.stdin.on('data', (chunk) => {
    held += chunk;
    let at;
    while ((at = held.indexOf('\\n')) >= 0) {
      const message = JSON.parse(held.slice(0, at)); held = held.slice(at + 1);
      if (message.method === 'session/prompt') continue;
      const agent = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}').default_agent;
      const result = message.method === 'initialize' ? { protocolVersion: 1 } : message.method === 'session/new' ? { sessionId: 'fixture_session', modes: { currentModeId: agent } } : { stopReason: 'end_turn' };
      console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    }
  });
}
`);
  const harness = HARNESSES.find((entry) => entry.id === id)!;
  writeFileSync(join(bin, harness.binary), `#!/bin/sh\nexec '${process.execPath}' '${script}'\n`, { mode: 0o755 });
  const pids = (): number[] => existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, 'utf8')) as number[] : [];
  return { dir, bin, pids, cleanup: () => {
    for (const pid of [...pids(), ...(existsSync(helperReady) ? [Number(readFileSync(helperReady, 'utf8'))] : [])]) {
      try { process.kill(pid, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
    rmSync(dir, { recursive: true, force: true });
  } };
}

async function ready(pids: () => number[]): Promise<void> {
  await bounded((async () => {
    while (pids().length !== 2) await new Promise((resolve) => { setTimeout(resolve, 10); });
  })());
  expect(pids().every(alive)).toBe(true);
}

describe('a harness process owner', () => {
  for (const harness of HARNESSES.filter((h) => h.id === 'claude-code')) {
    for (const detached of [false, true]) {
      const endings = detached ? ['abort'] as const : ['consumer exception', 'abort', 'leader exit'] as const;
      for (const ending of endings) {
        it(`${harness.id} awaits ${detached ? 'detached helper pipe disposal' : 'leader and TERM-ignoring descendant cleanup'} on ${ending}`, async () => {
          const f = fixture(harness.id, ending === 'leader exit', detached);
          const previousPath = process.env.PATH;
          process.env.PATH = `${f.bin}:${previousPath ?? ''}`;
          const server = Bun.serve({ port: 0, fetch: async (request) => {
            const body = await request.json() as { id: number; method: string };
            return Response.json({ jsonrpc: '2.0', id: body.id, result: body.method === 'tools/list' ? { tools: [] } : { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } });
          } });
          const config = join(f.dir, 'mcp.json');
          writeFileSync(config, JSON.stringify({ mcpServers: { myco: { url: `http://127.0.0.1:${server.port}/mcp`, headers: {} } } }));
          const stopping = new AbortController();
          const stream = driverFor(harness.id)!.run({ prompt: 'fixture', scratchDir: f.dir, mcpConfigPath: config, credentialEnv: {} }, stopping.signal);
          const iterator = stream[Symbol.asyncIterator]();
          try {
            if (ending === 'leader exit') {
              const events: RunEvent[] = [];
              await bounded((async () => { for await (const event of stream) events.push(event); })());
              expect(events.at(-1)?.kind).toBe('ended');
              expect(f.pids()).toHaveLength(2);
            } else if (ending === 'consumer exception') {
              const consumerError = new Error('fixture evidence write failed');
              async function consume(): Promise<void> {
                for await (const event of { [Symbol.asyncIterator]: () => iterator }) {
                  if (event.kind !== 'started') continue;
                  await ready(f.pids);
                  throw consumerError;
                }
              }
              await expect(bounded(consume())).rejects.toBe(consumerError);
            } else {
              let first = await bounded(iterator.next());
              while (!first.done && first.value.kind !== 'started') first = await bounded(iterator.next());
              expect(first.value?.kind).toBe('started');
              await ready(f.pids);
              if (detached) {
                const groups = f.pids().map((pid) => String(readTestProcessGroupId(pid)));
                expect(groups[0]).not.toBe(groups[1]);
              }
              if (ending === 'abort') {
                const drain = (async () => { while (!(await iterator.next()).done) { /* consume through process exit */ } })();
                stopping.abort();
                await bounded(Promise.all([drain, iterator.return!()]));
              } else await bounded(iterator.return!());
            }
            expect(f.pids().map(alive)).toEqual([false, detached]);
          } finally {
            stopping.abort();
            f.cleanup();
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            await server.stop(true);
          }
        }, BOUND_MS * 3);
      }
    }
  }
});
