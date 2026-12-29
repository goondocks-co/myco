/**
 * How a worker lists its harnesses' models, and when it reports them.
 *
 * A listing is started as a run is, through its driver's launch, and stopped as a process group, so it leaves no
 * helper, home or temp file behind.
 *
 * One path lists every harness from its manifest's declaration, so the cases here are the two declaration kinds run
 * against real processes: a command whose output is one id per line, and an exchange of JSON lines whose answer holds
 * the list. A listing that never answers is stopped, and leaves no process behind. The reporter sends what was listed
 * one harness at a time, keeps a report the Deployment could not be reached for, and never holds up its caller.
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MODEL_CATALOG_REFRESH_MS, type ModelCatalog } from '@goondocks/myco-shared/execution-profile';
import { listHarnessModels, type HarnessListing } from '@myco/runner/models.js';
import { startHarness } from '@myco/runner/drivers/stream.js';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';
import { modelCatalogs } from '@myco/runner/catalogs.js';
import type { WorkerAnswer } from '@myco/runner/loop.js';

const signal = (): AbortSignal => new AbortController().signal;
/** A process that writes `script`'s output, run by this test's own JavaScript runtime. */
const node = (script: string): { binary: string; args: string[] } => ({ binary: process.execPath, args: ['-e', script] });

describe('reporting what was listed', () => {
  const catalog = (harness: string): ModelCatalog => ({ harness, source: { kind: 'command', command: harness }, signIn: 'worker-login', fetchedAt: 1, models: [{ id: `${harness}/m`, label: `${harness}/m` }] });
  const ANSWERED: WorkerAnswer = { kind: 'answered', body: { persisted: true, recorded: true }, accounting: true, executionProfile: true, profileOutcome: true, modelCatalog: true, steps: true };
  const settle = () => Bun.sleep(5);

  function rig(answers: WorkerAnswer[], listed: HarnessListing[] = [{ ok: true, catalog: catalog('codex') }, { ok: true, catalog: catalog('opencode') }]) {
    let now = 0;
    const sent: string[] = [];
    const lines: string[] = [];
    let listings = 0;
    let order = 0;
    const reporter = modelCatalogs({
      issueOrder: (floor = 0) => (order = Math.max(order, floor) + 1),
      harnesses: ['codex', 'opencode'],
      list: async () => { listings += 1; return listed; },
      send: async (c) => { sent.push(c.harness); return answers.shift() ?? ANSWERED; },
      log: (line) => lines.push(line),
      clock: () => now,
    });
    return { reporter, sent, lines, listings: () => listings, advance: (ms: number) => { now += ms; } };
  }

  it('lists once, then sends each harness\'s catalog on its own pass, and lists again only once the refresh is due', async () => {
    const r = rig([]);
    r.reporter.due(); await settle();
    expect({ listings: r.listings(), sent: r.sent }).toEqual({ listings: 1, sent: [] });
    r.reporter.due(); await settle();
    r.reporter.due(); await settle();
    r.reporter.due(); await settle();
    expect({ listings: r.listings(), sent: r.sent }).toEqual({ listings: 1, sent: ['codex', 'opencode'] });
    r.advance(MODEL_CATALOG_REFRESH_MS - 1);
    r.reporter.due(); await settle();
    expect(r.listings()).toBe(1);
    r.advance(1);
    r.reporter.due(); await settle();
    expect(r.listings()).toBe(2);
  });
});

/** Whether process `pid` is alive. */
const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
/** A pid a process wrote, once it has: the file is there, empty, a moment before the pid is, and pid 0 always looks alive. */
async function pidIn(file: string): Promise<number> {
  for (let i = 0; i < 100 && !(existsSync(file) && Number(readFileSync(file, 'utf8')) > 0); i += 1) await Bun.sleep(20);
  return Number(readFileSync(file, 'utf8'));
}

describe('a listing leaves nothing behind', () => {
  it('stops a run harness\'s helpers with it when the run is stopped', async () => {
    const dir = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-run-group-')));
    const helper = join(dir, 'helper.pid');
    const stopping = new AbortController();
    const { binary, args } = node(`
      const { spawn } = require('node:child_process');
      spawn(process.execPath, ['-e', ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(helper)}, String(process.pid)); setInterval(() => {}, 1000);`)}], { stdio: 'inherit' });
      setInterval(() => {}, 1000);`);
    const started = startHarness(binary, args, { cwd: dir, env: {}, signal: stopping.signal });
    const helperPid = await pidIn(helper);
    stopping.abort();
    await started.exit;
    for (let i = 0; i < 100 && alive(helperPid); i += 1) await Bun.sleep(20);
    expect(alive(helperPid)).toBe(false);
  });
});

describe('a listing starts its harness as a run on the machine\'s own login starts it', () => {
  /** Stubs on PATH for `binaries`, a home of the test's own, and these variables set, for the length of `body`. */
  async function onStubs(binaries: Record<string, string>, set: Record<string, string>, body: (dir: string) => Promise<void>): Promise<void> {
    const dir = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-listing-env-')));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const [name, script] of Object.entries(binaries)) writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const saved = Object.fromEntries(['PATH', 'HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', ...Object.keys(set)].map((key) => [key, process.env[key]]));
    process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
    process.env.HOME = join(dir, 'home');
    process.env.CODEX_HOME = join(dir, 'home', '.codex');
    process.env.CLAUDE_CONFIG_DIR = join(dir, 'home', '.claude');
    mkdirSync(join(dir, 'home', '.codex'), { recursive: true });
    writeFileSync(join(dir, 'home', '.codex', 'auth.json'), '{"tokens":{"fixture":true}}');
    Object.assign(process.env, set);
    try { await body(dir); } finally {
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  }

  it('in a Codex home of its own that holds the machine\'s login, and leaves no home, temp file or helper behind', async () => {
    await onStubs({
      codex: [
        'printf \'%s\\n\' "$CODEX_HOME" > "$(dirname "$0")/../codex-home"',
        'ls "$CODEX_HOME" > "$(dirname "$0")/../codex-home-files"',
        'mkdir -p "$CODEX_HOME/.tmp/git-fetch" && touch "$CODEX_HOME/.tmp/git-fetch/pack"',
        'sleep 30 &',
        'printf \'%s\\n\' "$!" > "$(dirname "$0")/../helper.pid"',
        'while IFS= read -r line; do',
        '  case "$line" in',
        '    *\'"cursor":"p2"\'*) printf \'%s\\n\' \'{"id":2,"result":{"data":[{"id":"gpt-6-luna","displayName":"GPT-6-Luna"}],"nextCursor":null}}\' ;;',
        '    *\'"id":2\'*) printf \'%s\\n\' \'{"id":2,"result":{"data":[{"id":"gpt-6.1-sol","displayName":"GPT-6.1-Sol","isDefault":true}],"nextCursor":"p2"}}\' ;;',
        '  esac',
        'done',
      ].join('\n'),
    }, {}, async (dir) => {
      const root = join(dir, 'runs');
      const listed = await listHarnessModels('codex', root, signal());
      expect(listed).toMatchObject({ ok: true, catalog: { models: [{ id: 'gpt-6.1-sol', isDefault: true }, { id: 'gpt-6-luna' }] } });
      const home = readFileSync(join(dir, 'codex-home'), 'utf8').trim();
      expect(home.startsWith(`${root}/`)).toBe(true);
      expect(readFileSync(join(dir, 'codex-home-files'), 'utf8').split('\n').filter(Boolean).sort()).toEqual(['auth.json', 'config.toml']);
      expect(readdirSync(root)).toEqual([]);
      expect(existsSync(join(dir, 'home', '.codex', '.tmp'))).toBe(false);
      expect(alive(await pidIn(join(dir, 'helper.pid')))).toBe(false);
    });
  });
});
