import { afterEach, describe, expect, it } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { CutoverBackup } from '@myco/member/cutover-backup.js';
import { identifyLegacyExecutable, LEGACY_EXECUTABLE_RECORD } from '@myco/cli/cutover-executable.js';
import type { MycoUnit } from '@myco/member/legacy-unit-files.js';
import { sandboxChildEnv, resolveTestTool } from '../../scripts/test-environment.ts';

const PWSH = resolveTestTool('pwsh', process.env.PATH ?? '') ?? '';
const SHELL_TEST_TIMEOUT_MS = 60_000;
const SHELL_PROCESS_TIMEOUT_MS = 45_000;

function runShell(command: string, args: string[], options: SpawnSyncOptions) {
  const result = spawnSync(command, args, { ...options, encoding: 'utf8', timeout: SHELL_PROCESS_TIMEOUT_MS });
  if (result.error) throw result.error;
  return result;
}
const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const digest = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o755 }); };
function fixture(platform: NodeJS.Platform = 'darwin') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-cutover-backup-')); made.push(home);
  const executable = path.join(home, 'bin', platform === 'win32' ? 'myco.exe' : 'myco');
  write(executable, '2.0 executable');
  write(path.join(home, 'install.json'), JSON.stringify({ version: '2.0.0', bin: executable, binary_sha256: digest(executable) }));
  const unit: MycoUnit = { executable, home, file: path.join(home, 'co.goondocks.myco.service'), args: ['daemon'], label: 'co.goondocks.myco', scope: 'user' };
  write(unit.file, executable + ' daemon');
  const slot = (version: string, bytes = version) => { const file = path.join(home, 'bin', 'versions', version, path.basename(executable)); write(file, bytes); return file; };
  const backup = new CutoverBackup(path.join(home, 'backup'), 'cutover', platform);
  const recipe = () => { backup.takeLegacyUnit(unit, identifyLegacyExecutable(unit, platform)); backup.pruneUnchanged(); return fs.readFileSync(path.join(backup.dir, 'restore.md'), 'utf8'); };
  return { home, executable, unit, slot, backup, recipe };
}

function offlineLegacyDownload(home: string) {
  const tools = path.join(home, 'tools'); fs.mkdirSync(tools);
  const artifact = path.join(home, 'old'); write(artifact, '#!/bin/sh\necho 1.4.8\n');
  const asset = 'myco-darwin-' + (process.arch === 'arm64' ? 'arm64' : 'x64');
  const sums = path.join(home, 'sums'); write(sums, digest(artifact) + '  ' + asset + '\n');
  const requests = path.join(home, 'download-requests');
  write(path.join(tools, 'curl'), `#!/bin/sh
url=""; out=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; -w) shift 2 ;; --proto) shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac; done
printf '%s\n' "$url" >> '${requests}'
case "$url" in
  *matching-refs*) printf '%s' '[{"ref":"refs/tags/myco/v1.4.9"},{"ref":"refs/tags/myco/v1.4.8"}]' ;;
  *releases/tags/*1.4.9) printf '%s' '{"prerelease":false,"draft":true}' > "$out"; printf 200 ;;
  *releases/tags/*1.4.8) printf '%s' '{"prerelease":false,"draft":false}' > "$out"; printf 200 ;;
  *myco%2Fv1.4.8/SHA256SUMS) cp '${sums}' "$out" ;;
  *myco%2Fv1.4.8/myco-darwin-*) cp '${artifact}' "$out" ;;
  *) exit 97 ;;
esac
`);
  return { artifact, asset, requests, env: sandboxChildEnv(home, { PATH: tools + path.delimiter + process.env.PATH }) };
}

describe('cutover executable recovery', () => {
  it.each([undefined, '1.4.8'])('reinstalls a missing executable using recorded version %s or the latest 1.4 release', (version) => {
    const f = fixture();
    if (version) write(path.join(f.home, 'service', 'daemon.json'), JSON.stringify({ version }));
    const recipe = f.recipe();
    expect(recipe).toContain('No saved Myco 1.x executable could be identified.');
    expect(recipe).toContain('at ' + f.executable + ' before starting the service.');
    if (version) { expect(recipe).toContain("version='1.4.8'"); expect(recipe).not.toContain('matching-refs'); }
    else { expect(recipe).toContain('previous exact version was not recorded'); expect(recipe).toContain('latest Myco 1.4 release'); }
    const download = offlineLegacyDownload(f.home);
    const commands = [...recipe.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1]).join('\n');
    const undo = runShell('sh', ['-c', commands], { cwd: f.home, env: download.env, encoding: 'utf8' });
    expect({ status: undo.status, stderr: undo.stderr }).toEqual({ status: 0, stderr: '' });
    expect(fs.readFileSync(f.executable)).toEqual(fs.readFileSync(download.artifact));
  }, SHELL_TEST_TIMEOUT_MS);

  for (const shell of ['sh', 'bash', 'zsh']) {
    const available = resolveTestTool(shell, [process.env.PATH, '/bin', '/usr/bin'].join(path.delimiter));
    it.skipIf(!available)(`runs every POSIX recovery fence in ${shell} (requires an installed ${shell})`, () => {
      for (const state of ['saved', 'missing-pinned', 'missing-latest', 'present']) {
        const f = fixture(); const download = offlineLegacyDownload(f.home);
        const settings = path.join(f.home, "agent's settings.json"); write(settings, 'original agent settings');
        f.backup.take(settings); write(settings, 'changed agent settings');
        if (state === 'saved') f.slot('1.4.8', fs.readFileSync(download.artifact, 'utf8'));
        if (state === 'missing-pinned') write(path.join(f.home, 'service/daemon.json'), JSON.stringify({ version: '1.4.8' }));
        if (state === 'present') { write(f.executable, fs.readFileSync(download.artifact, 'utf8')); f.slot('1.4.8', fs.readFileSync(download.artifact, 'utf8')); }
        const recipe = f.recipe();
        const fences = [...recipe.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1]);
        expect(fences.length).toBeGreaterThan(0);
        for (const fence of fences) {
          const flags = shell === 'zsh' ? ['-f'] : shell === 'bash' ? ['--noprofile', '--norc'] : [];
          if (!available) throw new Error('The requested shell is unavailable.');
          const undo = runShell(available, [...flags, '-c', fence], { cwd: f.home, env: download.env, encoding: 'utf8' });
          expect({ state, code: undo.status, stderr: undo.stderr }).toEqual({ state, code: 0, stderr: '' });
        }
        expect(fs.readFileSync(f.executable)).toEqual(fs.readFileSync(download.artifact));
        expect(fs.readFileSync(settings, 'utf8')).toBe('original agent settings');
        if (state === 'saved' && shell === 'sh') {
          // A saved program that changed since is not put back.
          for (const entry of f.backup.all) if ('recovery' in entry && entry.recovery.kind === 'saved') write(entry.recovery.source, 'changed');
          write(f.executable, 'in place');
          expect(fences.map(fence => runShell('sh', ['-c', fence], { cwd: f.home, env: download.env }).status)).toContain(1);
          expect(fs.readFileSync(f.executable, 'utf8')).toBe('in place');
        }
        if (state === 'missing-latest') {
          const requests = fs.readFileSync(download.requests, 'utf8').trim().split('\n');
          expect(requests.filter(url => url.includes('/releases/tags/')).map(url => url.split('myco%2Fv')[1])).toEqual(['1.4.9', '1.4.8']);
          expect(requests.filter(url => url.includes('/download/'))).toEqual([
            'https://github.com/goondocks-co/myco/releases/download/myco%2Fv1.4.8/' + download.asset,
            'https://github.com/goondocks-co/myco/releases/download/myco%2Fv1.4.8/SHA256SUMS',
          ]);
        }
      }
    }, SHELL_TEST_TIMEOUT_MS);
  }

  it.each([false, true])('never restores a modified stable-only preserved slot (daemon state %s)', (daemon) => {
    const f = fixture(); const slot = f.slot('1.4.8', 'original 1.4 executable');
    write(path.join(f.home, LEGACY_EXECUTABLE_RECORD), JSON.stringify({ path: slot, sha256: digest(slot), version: '1.4.8', replaced_at: f.executable }));
    write(slot, 'MODIFIED after install');
    if (daemon) write(path.join(f.home, 'service', 'daemon.json'), JSON.stringify({ version: '1.4.8' }));
    expect(identifyLegacyExecutable(f.unit)).toMatchObject({ kind: 'missing', candidates: [], version: '1.4.8' });
    const recipe = f.recipe();
    expect(recipe).toContain("version='1.4.8'"); expect(recipe).not.toContain('- ' + slot);
    expect(f.backup.all.some(entry => 'recovery' in entry && entry.recovery.kind === 'saved')).toBe(false);
    const artifact = path.join(f.home, 'pinned-original'); write(artifact, 'original 1.4 executable');
    const tools = path.join(f.home, 'tools');
    write(path.join(tools, 'curl'), `#!/bin/sh
url=""; out=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; --proto) shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac; done
case "$url" in
  *myco%2Fv1.4.8/SHA256SUMS) printf '%s  myco-darwin-${process.arch}\n' '${digest(artifact)}' > "$out" ;;
  *myco%2Fv1.4.8/myco-darwin-*) cp '${artifact}' "$out" ;;
  *) exit 97 ;;
esac
`);
    const commands = [...recipe.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1]).join('\n');
    const undo = runShell('sh', ['-c', commands], { cwd: f.home, env: sandboxChildEnv(f.home, { PATH: tools + path.delimiter + process.env.PATH }), encoding: 'utf8' });
    expect({ status: undo.status, stderr: undo.stderr }).toEqual({ status: 0, stderr: '' });
    expect(fs.readFileSync(f.executable, 'utf8')).toBe('original 1.4 executable');
  }, SHELL_TEST_TIMEOUT_MS);

  it.skipIf(PWSH === '')('stops the Windows restore recipe on a failed executable copy', () => {
    const f = fixture('win32'); f.slot('1.4.8', 'saved 1.4 bytes');
    const recipe = f.recipe();
    const commands = [...recipe.matchAll(/```powershell\n([\s\S]*?)```/g)].map(match => match[1]).join('\n');
    const marker = path.join(f.home, 'start-step');
    const failing = `function Copy-Item {
      [CmdletBinding()] param($LiteralPath, $Destination, [switch]$Force)
      Write-Error 'fixture executable copy failure'
    }
`;
    const undo = runShell(PWSH, ['-NoProfile', '-NonInteractive', '-Command', failing + commands + `\nSet-Content -LiteralPath '${marker}' -Value started`], {
      cwd: f.home, env: sandboxChildEnv(f.home), encoding: 'utf8',
    });
    expect(undo.status).not.toBe(0); expect(undo.stderr).toContain('fixture executable copy failure');
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(f.executable, 'utf8')).toBe('2.0 executable');
  }, SHELL_TEST_TIMEOUT_MS);
});
