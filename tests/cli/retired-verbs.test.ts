import { afterAll, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { legacyFixtureHome } from '../setup/fixtures/legacy-home.ts';
import { sandboxChildEnv } from '../../scripts/test-environment.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-retired-verbs-'));
const legacy = legacyFixtureHome(root);
const cwd = legacy.projects[0].root;
execFileSync('git', ['init', '-q', cwd]);
const env = sandboxChildEnv(root, { HOME: legacy.home, MYCO_HOME: path.join(root, 'member-home') });
const fixture = path.resolve(import.meta.dir, '../fixtures/no-legacy-spawn.ts');
const before = fs.readFileSync(legacy.vault);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

it('refuses legacy restore without spawning a process or touching the vault', () => {
  const result = spawnSync(process.execPath, [fixture, '__restore-backup'], { cwd, env, encoding: 'utf8', timeout: 15_000 });
  expect(result.stderr).not.toContain('FORBIDDEN_PROCESS_SPAWN');
  expect(result.status).toBe(1);
  expect(fs.readFileSync(legacy.vault)).toEqual(before);
});
