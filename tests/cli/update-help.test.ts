import { afterAll, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandboxChildEnv } from '../../scripts/test-environment.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-update-help-'));
const cli = path.resolve('packages/myco/src/cli.ts');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
function help(...args: string[]): string {
  const ran = spawnSync(process.execPath, [cli, ...args, '--help'], { cwd: root, env: sandboxChildEnv(root), encoding: 'utf8', timeout: 30_000 });
  expect({ status: ran.status, stderr: ran.stderr }).toEqual({ status: 0, stderr: '' });
  return ran.stdout;
}
it('lists the one update command with its channel and names its alias once in each help', () => {
  for (const legacy of [false, true]) {
    if (legacy) fs.mkdirSync(path.join(root, '.myco', 'groves'), { recursive: true });
    const list = help();
    expect(list).toMatch(/update \(alias: upgrade\)\s+Update Myco on this machine's release channel/);
    expect(list).not.toContain('Update vault files');
    expect(list.match(/alias: upgrade/g)).toHaveLength(1);
  }
  expect(help()).toMatch(/config .*set update\.channel <channel>\s+Show settings, or change this machine's release channel for good/);
  expect(help('config')).toContain('myco config set update.channel <stable|beta|alpha>');
  const update = help('update');
  expect(update).toContain('To change it for good');
  expect(update).toContain('myco config set update.channel <channel>');
  expect(update).toBe(help('upgrade'));
  expect(update).toContain('Usage: myco update');
  expect(update).toContain('Without an installed runner, an explicit version can step back.');
  expect(update).toContain('Turn automatic member updates off or on; no update run');
  for (const flag of ['--check', '--channel', '--target-version', '--skip-binary', '--claim', '--source-checkout', '--source-commit']) expect(update).toContain(flag);
  expect(update.match(/Alias: myco upgrade/g)).toHaveLength(1);
});
it('every listed top-level command has specific help before any vault or membership gate', () => {
  const commands = [...new Set([...help().matchAll(/^  ([a-z][a-z-]*)\s/gm)].map(match => match[1]!))];
  for (const command of commands) {
    const text = help(command);
    expect({ command, text }).not.toEqual({ command, text: expect.stringContaining('for the full command list') });
    expect(text.trim().length).toBeGreaterThan(`Usage: myco ${command} [args]`.length);
  }
});

it('documents Windows recovery when an interrupted update leaves no live executable', () => {
  const guide = fs.readFileSync(path.resolve('docs/updates.md'), 'utf8');
  expect(guide).toContain('if `myco.exe` is missing');
  expect(guide).toContain('move "<bin-dir>\\myco.prev.exe" "<bin-dir>\\myco.exe"');
});

it('explains that a runner keeps updating and enabling member updates takes effect at the next coding session', () => {
  const guide = fs.readFileSync(path.resolve('docs/updates.md'), 'utf8');
  expect(guide).toContain('An installed runner on the same machine keeps updating between runs even when automatic member updates are off.');
  expect(guide).toContain('Turning updates on checks for an update at the next coding session with enough time.');
  expect(guide).not.toContain('next helper pass due');
});
