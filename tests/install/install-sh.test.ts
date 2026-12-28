/**
 * `docs/install.sh`, the Myco 2.0 installer, run for real in a temporary HOME.
 *
 * The binary it installs is a tiny compiled stand-in served from a local
 * directory (`MYCO_INSTALL_FROM`), so the whole flow runs, checksum and
 * macOS signature check included, with no network. GitHub release resolution
 * is exercised through a `curl` on PATH that answers with a fixed releases
 * list, with and without `jq`.
 *
 * What it is judged by: a first-time install places the binary, PATH and the
 * install marker, starts nothing, and points at `myco setup`; on a machine
 * already joined to a Deployment it refreshes the agents' Myco setup with the
 * build it installed, and says how to do it by hand if that fails; on a machine
 * with positive 1.x evidence it keeps 1.x updates unless replacement is explicit;
 * an explicit channel with a 2.x candidate requires --replace-1.4; an unknown
 * binary is preserved and refused; a dry run says
 * which it would do and changes nothing; a binary that fails its checksum,
 * is missing from SHA256SUMS or does not run is never installed; only a
 * well-formed, non-draft Myco 2.x tag is chosen, in semver order, a
 * prerelease only on its eligible preview channel; fresh defaults choose stable
 * 2.x, then beta, then alpha, and never 1.x; every request is
 * HTTPS-only; a script cut short runs nothing; `--serve` remains available
 * for 1.4 installs and is refused for 2.0 installs.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { sandboxChildEnv, assertTestPath, resolveTestTool } from '../../scripts/test-environment.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(import.meta.dir, '..', '..', 'docs', 'install.sh');
const TARGET = `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
const HAS_CC = spawnSync('sh', ['-c', 'command -v cc'], { encoding: 'utf8' }).status === 0;

/** The tools the installer uses, linked into one directory: a PATH with exactly these on it. */
const mockedToolPaths = new Set<string>();
function toolbox(dir: string, opts: { jq: boolean; curl?: string }): string {
  fs.mkdirSync(dir, { recursive: true });
  const tools = ['sh', 'env', 'uname', 'mktemp', 'sed', 'grep', 'awk', 'sort', 'head', 'tail', 'cut', 'tr', 'cat', 'rm', 'mkdir', 'mv', 'cp', 'chmod', 'sleep', 'kill', 'date',
    'ln', 'readlink', 'cmp', 'sha256sum', 'shasum', 'codesign', 'xattr', 'perl', ...(opts.jq ? ['jq'] : [])];
  for (const tool of tools) {
    const found = resolveTestTool(tool);
    if (found) fs.symlinkSync(found, path.join(dir, tool));
  }
  fs.writeFileSync(path.join(dir, 'curl'), opts.curl ?? '#!/bin/sh\necho "TEST SAFETY: public installer downloads are disabled" >&2\nexit 97\n');
  fs.chmodSync(path.join(dir, 'curl'), 0o755);
  mockedToolPaths.add(dir);
  return dir;
}

/**
 * A `curl` that answers the releases list with `releases` (HTTP 200). A download is served from `serve` when given,
 * by the file name the URL ends in; otherwise it gets the releases list too. `log` records each call's arguments.
 */
const releasesCurl = (releases: unknown, file: string, opts: { pretty?: boolean; log?: string; serve?: string; pages?: unknown[][]; current?: string } = {}): string => {
  fs.writeFileSync(file, opts.pretty ? JSON.stringify(releases, null, 2) : JSON.stringify(releases));
  for (const [i, page] of (opts.pages ?? []).entries()) fs.writeFileSync(`${file}.${i + 1}`, JSON.stringify(page));
  return `#!/bin/sh\n${opts.log ? `echo "$*" >> '${opts.log}'\n` : ''}out=""; url=""\nwhile [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; -w|-H) shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac; done\n`
    + `[ -n "$out" ] || exit 22\n`
    + (opts.serve ? `case "$url" in */releases/download/*) cp "${opts.serve}/\${url##*/}" "$out" || exit 22; exit 0 ;; esac\n` : '')
    + (opts.pages ? `page=1; case "$url" in *'&page='*) page="\${url##*page=}" ;; esac\ncp '${file}.'"$page" "$out"\nprintf 200\n` : `cp '${file}' "$out"\nprintf 200\n`);
};

/** Every temporary directory a test makes, removed when the file's tests end. */
const made: string[] = [];
const tmp = (prefix: string): string => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); made.push(dir); return dir; };
afterAll(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

const standInHashes = new Set<string>();
const digest = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

interface Run { status: number | null; out: string; home: string }

function install(home: string, env: Record<string, string>, args: string[] = [], toolPath?: string, stdin = false): Run {
  if (!env.MYCO_INSTALL_FROM && !mockedToolPaths.has(toolPath ?? '')) throw new Error('TEST SAFETY: installer requires an offline source or mocked curl');
  if (env.MYCO_BIN_DIR !== undefined) assertTestPath(home, path.resolve(home, env.MYCO_BIN_DIR), 'MYCO_BIN_DIR');
  if (env.MYCO_INSTALL_FROM) {
    assertTestPath(process.env.MYCO_TEST_RUN_ROOT!, env.MYCO_INSTALL_FROM, 'MYCO_INSTALL_FROM');
    const binaries = fs.readdirSync(env.MYCO_INSTALL_FROM).filter(name => /^myco-(darwin|linux)-/.test(name));
    if (binaries.length === 0 || binaries.some(name => !standInHashes.has(digest(path.join(env.MYCO_INSTALL_FROM, name))))) {
      throw new Error('TEST SAFETY: installer accepts only generated stand-in binaries');
    }
  }
  const result = spawnSync('sh', stdin ? ['-s', '--', ...args] : [SCRIPT, ...args], {
    cwd: home,
    ...(stdin ? { input: fs.readFileSync(SCRIPT, 'utf8') } : {}),
    env: sandboxChildEnv(home, { PATH: toolPath ?? offlineTools, ...env }, {}), encoding: 'utf8', timeout: 90_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, out: `${result.stdout}${result.stderr}`.replace(/\x1b\[[0-9;]*m/g, ''), home };
}

/** Every file under `dir`, relative to it. */
const files = (dir: string): string[] => (fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort() : []);

let artifacts: string;
let offlineTools: string;
/**
 * Install sources: a good build, one whose bytes no longer match SHA256SUMS, one SHA256SUMS does not list, one that
 * does not run, and two builds that record every other command they are given in `$MYCO_HOME/commands.log`, one
 * answering it and one failing it.
 */
const sources = { tampered: '', unlisted: '', broken: '', invalidVersion: '', recording: '', refusing: '', slow: '', stalling: '', legacyRecording: '', stable: '', newerBeta: '', alpha: '', probeRecording: '' };
beforeAll(() => {
  offlineTools = toolbox(tmp('myco-install-offline-tools-'), { jq: false });
  artifacts = tmp('myco-install-artifacts-');
  if (!HAS_CC) return;
  const build = (dir: string, body: string): string => {
    fs.mkdirSync(dir, { recursive: true });
    const source = path.join(dir, 'stand-in.c');
    fs.writeFileSync(source, `#include <stdio.h>\nint main(void) { ${body} }\n`);
    const binary = path.join(dir, `myco-${TARGET}`);
    const compiled = spawnSync('cc', ['-o', binary, source], { encoding: 'utf8' });
    expect({ status: compiled.status, stderr: compiled.stderr }).toEqual({ status: 0, stderr: '' });
    fs.rmSync(source);
    return binary;
  };
  const sums = (binary: string, name = `myco-${TARGET}`): void => {
    const sha = crypto.createHash('sha256').update(fs.readFileSync(binary)).digest('hex');
    fs.writeFileSync(path.join(path.dirname(binary), 'SHA256SUMS'), `${sha}  ${name}\n`);
  };
  sums(build(artifacts, 'puts("2.0.0-beta.1"); return 0;'));
  sources.stable = path.join(artifacts, 'stable');
  sums(build(sources.stable, 'puts("2.0.0"); return 0;'));
  sources.newerBeta = path.join(artifacts, 'newer-beta');
  sums(build(sources.newerBeta, 'puts("2.1.0-beta.1"); return 0;'));
  sources.alpha = path.join(artifacts, 'alpha');
  sums(build(sources.alpha, 'puts("2.0.0-alpha.10"); return 0;'));
  sources.tampered = path.join(artifacts, 'tampered');
  const tampered = build(sources.tampered, 'puts("2.0.0-beta.1"); return 0;');
  sums(tampered);
  fs.appendFileSync(tampered, 'changed after signing the sums');
  sources.unlisted = path.join(artifacts, 'unlisted');
  sums(build(sources.unlisted, 'puts("2.0.0-beta.1"); return 0;'), 'myco-plan9-x64');
  sources.broken = path.join(artifacts, 'broken');
  sums(build(sources.broken, 'return 1;'));
  sources.invalidVersion = path.join(artifacts, 'invalid-version');
  sums(build(sources.invalidVersion, 'puts("not-a-version"); return 0;'));
  const recorder = (dir: string, exit: number, version = '2.0.0-beta.2'): string => {
    fs.mkdirSync(dir, { recursive: true });
    const source = path.join(dir, 'recorder.c');
    fs.writeFileSync(source, `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "--version") == 0) { puts("${version}"); return 0; }
  const char *home = getenv("MYCO_HOME");
  char file[4096];
  snprintf(file, sizeof file, "%s/commands.log", home ? home : "/nonexistent");
  FILE *log = fopen(file, "a");
  if (log) { for (int i = 1; i < argc; i++) fprintf(log, "%s%s", i > 1 ? " " : "", argv[i]); fputc('\\n', log); fclose(log); }
  if (${exit} != 0) { fputs("the Deployment could not be reached\\n", stderr); return ${exit}; }
  puts("Refreshed Claude Code.");
  return 0;
}
`);
    const binary = path.join(dir, `myco-${TARGET}`);
    expect(spawnSync('cc', ['-o', binary, source]).status).toBe(0);
    fs.rmSync(source);
    return binary;
  };
  sources.recording = path.join(artifacts, 'recording');
  sums(recorder(sources.recording, 0));
  sources.refusing = path.join(artifacts, 'refusing');
  sums(recorder(sources.refusing, 3));
  sources.legacyRecording = path.join(artifacts, 'legacy-recording');
  sums(recorder(sources.legacyRecording, 0, '1.4.8'));
  const compiled = (dir: string, program: string): string => {
    fs.mkdirSync(dir, { recursive: true });
    const source = path.join(dir, 'program.c');
    fs.writeFileSync(source, program);
    const binary = path.join(dir, `myco-${TARGET}`);
    expect(spawnSync('cc', ['-o', binary, source]).status).toBe(0);
    fs.rmSync(source);
    return binary;
  };
  sources.probeRecording = path.join(artifacts, 'probe-recording');
  sums(compiled(sources.probeRecording, `#include <stdio.h>
#include <stdlib.h>
int main(void) {
  FILE *log = fopen(getenv("MYCO_PROBE_LOG"), "w");
  const char *keys[] = {"HOME", "MYCO_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"};
  if (!log) return 1;
  for (int i=0;i<5;i++) fprintf(log, "%s=%s\\n", keys[i], getenv(keys[i]) ? getenv(keys[i]) : "");
  fclose(log); puts("2.0.0-beta.1"); return 0;
}
`));
  // The launch check stays active long enough for an interrupted install.
  sources.slow = path.join(artifacts, 'slow');
  sums(compiled(sources.slow, '#include <stdio.h>\n#include <unistd.h>\nint main(void) { sleep(6); puts("2.0.0-beta.1"); return 0; }\n'));
  // A build whose agent refresh never finishes, and ignores TERM, so only the watchdog's KILL stops it.
  sources.stalling = path.join(artifacts, 'stalling');
  sums(compiled(sources.stalling, `#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "--version") == 0) { puts("2.0.0-beta.2"); return 0; }
  signal(SIGTERM, SIG_IGN);
  sleep(60);
  return 0;
}
`));
  for (const file of files(artifacts).filter(file => /^myco-(darwin|linux)-/.test(path.basename(file)))) {
    standInHashes.add(digest(path.join(artifacts, file)));
  }
});

const freshHome = () => fs.realpathSync.native(tmp('myco-install-home-'));
const FROM = () => ({ MYCO_INSTALL_FROM: artifacts, MYCO_INSTALL_VERSION: '2.0.0-beta.1' });

/** A home Myco 1.4 set up: a vault, and optionally its binary where 2.0 goes. */
function legacyHome(opts: { binary: boolean }): { home: string; vault: string; binary: string } {
  const home = freshHome();
  const vault = path.join(home, '.myco', 'groves', 'grove_a', 'myco.db');
  fs.mkdirSync(path.dirname(vault), { recursive: true });
  fs.writeFileSync(vault, 'a 1.4 vault');
  const binary = path.join(home, '.myco', 'bin', 'myco');
  if (opts.binary) {
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, '#!/bin/sh\necho 1.4.8\n');
    fs.chmodSync(binary, 0o755);
    fs.writeFileSync(path.join(home, '.myco/install.json'), JSON.stringify({ channel: 'stable', version: '1.4.8', bin: binary, binary_sha256: digest(binary) }));
  }
  return { home, vault, binary };
}

describe('the Myco 2.0 installer', () => {

  it('refuses an unmocked public install before spawning a child', () => {
    const home = freshHome();
    expect(() => install(home, {}, ['--serve'])).toThrow(/TEST SAFETY: installer requires/);
    const untrusted = path.join(home, 'untrusted-tools');
    fs.mkdirSync(untrusted);
    expect(() => install(home, {}, [], untrusted)).toThrow(/TEST SAFETY: installer requires/);
    expect(() => install(home, { ...FROM(), MYCO_BIN_DIR: tmp('myco-untrusted-bin-') })).toThrow(/TEST SAFETY: spawned child MYCO_BIN_DIR/);
    const source = path.join(home, 'untrusted-binary');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, `myco-${TARGET}`), '#!/bin/sh\nexit 0\n');
    expect(() => install(home, { MYCO_INSTALL_FROM: source })).toThrow(/TEST SAFETY: installer accepts only generated/);
  });
  it.skipIf(!HAS_CC)('installs the binary for a first-time user, starts nothing, and points at `myco setup`', () => {
    const home = freshHome();
    const run = install(home, FROM());
    expect(run.status).toBe(0);
    expect(files(home)).toEqual(['.myco/bin/myco', '.myco/bin/versions/2.0.0-beta.1/myco', '.myco/install.json', '.profile', '.zprofile', '.zshenv']);
    expect(spawnSync(path.join(home, '.myco', 'bin', 'myco'), ['--version'], { cwd: home, env: sandboxChildEnv(home), encoding: 'utf8' }).stdout.trim()).toBe('2.0.0-beta.1');
    expect(fs.readFileSync(path.join(home, '.zshenv'), 'utf8')).toContain(`export PATH='${path.join(home, '.myco', 'bin')}':$PATH`);
    expect(run.out).toContain('Myco 2.0.0-beta.1 installed to');
    expect(run.out).toContain("  Run:\n    myco setup\n  It guides you through starting your own Myco, joining one, or running\n  Myco's work on an always-on machine (a runner).");
    expect(run.out).not.toContain('cutover');
    expect(run.out).not.toContain('service install');
    // A second run changes nothing it already set up.
    const zshenv = fs.readFileSync(path.join(home, '.zshenv'), 'utf8');
    expect(install(home, FROM()).status).toBe(0);
    expect(fs.readFileSync(path.join(home, '.zshenv'), 'utf8')).toBe(zshenv);
  });

  it.skipIf(!HAS_CC)('keeps the old complete marker when atomic publication fails', () => {
    const home = freshHome();
    expect(install(home, { ...FROM(), MYCO_CHANNEL: 'alpha' }).status).toBe(0);
    const marker = path.join(home, '.myco/install.json');
    const before = fs.readFileSync(marker, 'utf8');
    const bin = toolbox(tmp('myco-marker-tools-'), { jq: false });
    const mv = fs.readlinkSync(path.join(bin, 'mv'));
    fs.unlinkSync(path.join(bin, 'mv'));
    fs.writeFileSync(path.join(bin, 'mv'), `#!/bin/sh
last=''; for arg do last="$arg"; done
if [ "$last" = '${marker}' ]; then cat '${marker}' > '${home}/observed-marker'; exit 72; fi
exec '${mv}' "$@"
`, { mode: 0o755 });
    expect(install(home, { ...FROM(), MYCO_CHANNEL: 'beta' }, [], bin).status).toBe(72);
    expect(fs.readFileSync(path.join(home, 'observed-marker'), 'utf8')).toBe(before);
    expect(fs.readFileSync(marker, 'utf8')).toBe(before);
    expect(fs.readdirSync(path.dirname(marker)).filter(name => name.startsWith('.install.json-'))).toEqual([]);
  });

  describe('on a machine already joined to a Deployment', () => {
    /** A home holding a Deployment membership, as `myco login` leaves one. */
    const memberHome = (): string => {
      const home = freshHome();
      fs.mkdirSync(path.join(home, '.myco', 'member', 'deployments'), { recursive: true });
      fs.writeFileSync(path.join(home, '.myco', 'member', 'deployments', 'dep_1.json'), '{}');
      return home;
    };
    const from = (dir: string) => ({ MYCO_INSTALL_FROM: dir, MYCO_INSTALL_VERSION: '2.0.0-beta.2' });

    it.skipIf(!HAS_CC)('stops a refresh that never finishes, TERM then KILL, says it timed out, and keeps the install', () => {
      const home = memberHome();
      const started = Date.now();
      const run = install(home, { ...from(sources.stalling), MYCO_REFRESH_TIMEOUT: '1' });
      expect(run.status).toBe(0);
      expect(Date.now() - started).toBeLessThan(30_000);
      expect(run.out).toContain("Your agents' Myco setup was not refreshed: the refresh timed out after 1 s. Run: myco member provision --refresh");
      expect(run.out).not.toMatch(/Killed|Terminated/);
      expect(spawnSync(path.join(home, '.myco', 'bin', 'myco'), ['--version'], { cwd: home, env: sandboxChildEnv(home), encoding: 'utf8' }).stdout.trim()).toBe('2.0.0-beta.2');
    });
  });

  it.skipIf(!HAS_CC)('removes what it staged and installs nothing when it is interrupted', async () => {
    const home = freshHome();
    const bin = path.join(home, '.myco', 'bin');
    const child = spawn('sh', [SCRIPT], {
      cwd: home,
      env: sandboxChildEnv(home, { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', MYCO_INSTALL_FROM: sources.slow, MYCO_INSTALL_VERSION: '2.0.0-beta.1' }, {}), stdio: 'ignore',
    });
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    // Interrupted while it checks the staged build runs.
    const staged = () => fs.existsSync(bin) && fs.readdirSync(bin).some((name) => name.startsWith('.myco-install-'));
    for (let i = 0; i < 100 && !staged(); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(staged()).toBe(true);
    child.kill('SIGTERM');
    expect(await exited).toBe(130);
    expect(fs.readdirSync(bin)).toEqual([]);
  });

  it.skipIf(!HAS_CC)('launch checks isolate every configuration home under the probe home', () => {
    const home = freshHome();
    const log = path.join(home, 'probe-env.log');
    const run = install(home, { MYCO_INSTALL_FROM: sources.probeRecording, MYCO_INSTALL_VERSION: '2.0.0-beta.1', MYCO_PROBE_LOG: log });
    expect(run.status).toBe(0);
    const homes = Object.fromEntries(fs.readFileSync(log, 'utf8').trim().split('\n').map(line => line.split('=')));
    expect(homes.HOME).toStartWith(path.join(home, '.myco/bin/.myco-install-'));
    expect(path.basename(homes.HOME!)).toBe('probe-home');
    for (const key of ['HOME', 'MYCO_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']) {
      const relative = path.relative(homes.HOME!, homes[key]!);
      expect(homes[key]).not.toBe('');
      expect(relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))).toBe(true);
    }
  });

  describe('on a machine with Myco 1.4', () => {

    it('installs nothing by default, over a 1.x binary or beside 1.4 vaults, and says how to move over', () => {
      for (const binary of [true, false]) {
        const legacy = legacyHome({ binary });
        const before = files(legacy.home);
        const run = install(legacy.home, FROM());
        expect({ binary, status: run.status }).toEqual({ binary, status: 1 });
        expect(run.out).toContain(binary
          ? `Myco 1.4 is on this machine (its binary ${legacy.binary}, 1.4.8). Nothing was installed.`
          : `Myco 1.4 is on this machine (its vaults in ${path.join(legacy.home, '.myco', 'groves')}). Nothing was installed.`);
        expect(run.out).toContain("curl --proto '=https' --tlsv1.2 -fsSL https://myco.sh/install.sh | sh -s -- --replace-1.4");
        expect(run.out).toContain('myco cutover --dry-run');
        expect(run.out).toContain("moment until the machine is moved to 2.0. To move it, run:");
        expect(run.out).toContain("    myco setup --cutover\n  Setup guides the move.\n  Manual path: myco login <your-myco-address>, then myco cutover --dry-run (changes nothing).");
        expect(run.out).not.toContain('invite link');
        expect(run.out).toContain('docs/upgrade.md#upgrading-from-myco-14');
        expect(files(legacy.home)).toEqual(before);
        if (binary) expect(fs.readFileSync(legacy.binary, 'utf8')).toBe('#!/bin/sh\necho 1.4.8\n');
      }
    });

    it.skipIf(!HAS_CC)('takes 1.4\'s place when asked, by flag or by env, marks the slot so a running 1.4 does not adopt it, and moves nothing of 1.4', () => {
      for (const [env, args] of [[{}, ['--replace-1.4']], [{ MYCO_REPLACE_LEGACY: '1' }, []]] as const) {
        const legacy = legacyHome({ binary: true });
        const run = install(legacy.home, { ...FROM(), ...env }, [...args]);
        expect(run.status).toBe(0);
        expect(spawnSync(legacy.binary, ['--version'], { cwd: legacy.home, env: sandboxChildEnv(legacy.home), encoding: 'utf8' }).stdout.trim()).toBe('2.0.0-beta.1');
        expect(run.out).toContain('2.0 took its place, so 1.4 captures nothing until you move over.');
        expect(run.out).toContain("  Nothing was moved over. To guide the move to 2.0, run:\n    myco setup --cutover\n  It also offers running Myco's work on an always-on machine (a runner).\n  Manual path: myco login <your-myco-address>, then myco cutover --dry-run (changes nothing).\n  Review the preview before running myco cutover.\n  The 1.4 vaults stay where they are; the cutover copies and imports them.");

        expect(run.out).toContain('myco cutover --dry-run');
        expect(fs.readFileSync(legacy.vault, 'utf8')).toBe('a 1.4 vault');
        expect(files(path.join(legacy.home, '.myco')).filter((f) => !f.startsWith('bin/') && f !== 'install.json' && f !== 'legacy-executable.json')).toEqual(['groves/grove_a/myco.db']);
        // 1.4.8's idle adopt skips a versions/<v> slot holding this marker.
        const record = JSON.parse(fs.readFileSync(path.join(legacy.home, '.myco', 'legacy-executable.json'), 'utf8'));
        expect(record).toMatchObject({ version: '1.4.8', replaced_at: legacy.binary });
        expect(record.sha256).toBe(digest(record.path));
        expect(fs.readFileSync(record.path, 'utf8')).toBe('#!/bin/sh\necho 1.4.8\n');
        expect(files(path.join(legacy.home, '.myco', 'bin'))).toEqual([
          'myco', 'versions/1.4.8/myco', 'versions/2.0.0-beta.1/.adopt-failed', 'versions/2.0.0-beta.1/myco']);
      }
    });

    it.skipIf(!HAS_CC)('stops before overwriting if preserving the old executable fails', () => {
      const legacy = legacyHome({ binary: true });
      const before = digest(legacy.binary);
      const tools = toolbox(tmp('myco-install-copy-failure-'), { jq: false });
      const cp = resolveTestTool('cp')!;
      fs.unlinkSync(path.join(tools, 'cp'));
      fs.writeFileSync(path.join(tools, 'cp'), `#!/bin/sh
for arg in "$@"; do case "$arg" in */myco.legacy) exit 73 ;; esac; done
exec '${cp}' "$@"
`, { mode: 0o755 });
      const run = install(legacy.home, FROM(), ['--replace-1.4'], tools);
      expect(run.status).not.toBe(0); expect(run.out).toContain('Could not preserve');
      expect(digest(legacy.binary)).toBe(before);
      expect(fs.existsSync(path.join(path.dirname(legacy.binary), 'versions', '2.0.0-beta.1'))).toBe(false);
    });

    it.skipIf(!HAS_CC)('never publishes a truncated preservation copy into a legacy slot', () => {
      const legacy = legacyHome({ binary: true }); const before = digest(legacy.binary);
      const tools = toolbox(tmp('myco-install-truncated-copy-'), { jq: false });
      const cp = resolveTestTool('cp')!; fs.unlinkSync(path.join(tools, 'cp'));
      fs.writeFileSync(path.join(tools, 'cp'), `#!/bin/sh
for arg in "$@"; do case "$arg" in */myco.legacy) : > "$arg"; exit 0 ;; esac; done
exec '${cp}' "$@"
`, { mode: 0o755 });
      const run = install(legacy.home, FROM(), ['--replace-1.4'], tools);
      expect(run.status).not.toBe(0); expect(run.out).toContain('does not match');
      expect(digest(legacy.binary)).toBe(before);
      expect(fs.existsSync(path.join(path.dirname(legacy.binary), 'versions', '1.4.8', 'myco'))).toBe(false);
      expect(fs.existsSync(path.join(path.dirname(legacy.binary), 'versions', '2.0.0-beta.1'))).toBe(false);
    });
  });

  describe('installs nothing it cannot trust', () => {
    const cases = [
      ['a binary whose bytes do not match SHA256SUMS', 'tampered', 'Checksum mismatch for'],
      ['a binary SHA256SUMS does not list', 'unlisted', 'not found in SHA256SUMS; nothing was installed.'],
      ['a binary reporting another version', 'recording', 'The downloaded binary did not report the selected version; nothing was installed.'],
      ['a binary that does not run here', 'broken', 'The downloaded binary does not run on this machine; nothing was installed.'],
    ] as const;
    for (const [what, source, message] of cases) {
      it.skipIf(!HAS_CC)(what, () => {
        const home = freshHome();
        const run = install(home, { MYCO_INSTALL_FROM: sources[source], MYCO_INSTALL_VERSION: '2.0.0-beta.1' });
        expect(run.status).toBe(1);
        expect(run.out).toContain(message);
        expect(files(home)).toEqual([]);
      });
    }
  });

  it('runs nothing when the download is cut short', () => {
    const script = fs.readFileSync(SCRIPT, 'utf8');
    expect(script.trimEnd().split('\n').at(-1)).toBe('main "$@"');
    const cut = path.join(tmp('myco-install-cut-'), 'install.sh');
    fs.writeFileSync(cut, script.slice(0, script.lastIndexOf('main "$@"')));
    const home = freshHome();
    const result = spawnSync('sh', [cut], { env: sandboxChildEnv(home, { PATH: '/usr/bin:/bin', ...FROM() }, {}), encoding: 'utf8' });
    expect({ status: result.status, out: `${result.stdout}${result.stderr}` }).toEqual({ status: 0, out: '' });
    expect(files(home)).toEqual([]);
  });

  describe('chooses only Myco 2.x from the GitHub releases', () => {
    /** A release as GitHub lists it, with this machine's binary and SHA256SUMS attached unless `assets` says otherwise. */
    const release = (tag: string, prerelease = false, draft = false, assets = [`myco-${TARGET}`, 'SHA256SUMS']) => ({
      tag_name: tag, name: tag, prerelease, draft, assets: assets.map((name) => ({ name, uploader: { login: 'github-actions' } })),
    });
    const beforeGa = [release('myco/v1.4.8'), release('myco/v1.4.9-beta.1', true), release('myco/v2.0.0-beta.1', true), release('myco-shared/v2.0.0')];
    const afterGa = [...beforeGa, release('myco/v2.0.0'), release('myco/v2.1.0-beta.1', true)];
    for (const jq of [true, false]) {
      describe(jq ? 'with jq' : 'without jq', () => {
        const pick = (releases: unknown[], channel: string | undefined, opts: { pretty?: boolean; log?: string; args?: string[]; serve?: string; pages?: unknown[][]; current?: string; unknown?: boolean; state?: 'member' | 'cutover' | 'symlink' | 'empty' | 'vault'; stale?: boolean; staleVersion?: string; staleChannel?: string } = {}): Run => {
          const dir = tmp('myco-install-tools-');
          const tools = toolbox(path.join(dir, 'bin'), { jq, curl: releasesCurl(releases, path.join(dir, 'releases.json'), opts) });
          const home = freshHome();
          if (opts.current) {
            const bin = path.join(home, '.myco', 'bin'); fs.mkdirSync(bin, { recursive: true });
            const binary = path.join(bin, 'myco');
            const target = opts.state === 'symlink' ? path.join(home, 'existing-2.x') : binary;
            fs.writeFileSync(target, opts.state === 'empty' ? '' : `#!/bin/sh\n${opts.unknown ? `echo executed > '${path.join(home, 'executed-existing')}'\n` : ''}echo ${opts.current}\n`, { mode: 0o755 });
            if (opts.state === 'symlink') fs.symlinkSync(target, binary, 'file');
            if (!opts.unknown) fs.writeFileSync(path.join(home, '.myco/install.json'), JSON.stringify({ channel: channel ?? 'stable', version: opts.current, bin: path.join(bin, 'myco'), binary_sha256: digest(path.join(bin, 'myco')) }));
            if (opts.stale) {
              const slot = path.join(bin, 'versions', opts.current, 'myco');
              fs.mkdirSync(path.dirname(slot), { recursive: true });
              fs.copyFileSync(path.join(bin, 'myco'), slot);
              fs.writeFileSync(path.join(home, '.myco/install.json'), JSON.stringify({ channel: opts.staleChannel ?? 'stable', version: opts.staleVersion ?? '1.4.8', bin: path.join(bin, 'myco'), binary_sha256: '0'.repeat(64) }));
            }
          }
          if (opts.state === 'member' || opts.state === 'cutover') {
            const marker = path.join(home, '.myco/member', opts.state === 'member' ? 'deployments/d.json' : 'cutover.json');
            fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, '{}');
          }
          if (opts.state === 'vault') {
            const vault = path.join(home, '.myco/groves/g/myco.db');
            fs.mkdirSync(path.dirname(vault), { recursive: true }); fs.writeFileSync(vault, 'legacy vault');
          }
          return install(home, channel ? { MYCO_CHANNEL: channel } : {}, opts.args ?? ['--dry-run'], tools);
        };
        it('preserves unclassifiable files and links without selecting any 1.x release', () => {
          for (const state of [undefined, 'member', 'cutover', 'symlink', 'empty', 'vault'] as const) {
            const run = pick(beforeGa, undefined, { current: '2.0.0-alpha.1', unknown: true, state, args: [], serve: sources.legacyRecording });
            const binary = path.join(run.home, '.myco/bin/myco');
            expect(run.status).toBe(1);
            expect(run.out).toContain(`unclassifiable binary ${binary}`);
            expect(run.out).toContain('--replace-1.4');
            expect(run.out).toContain('https://myco.sh/install.');
            expect(run.out).not.toContain('Found: myco/v1.');
            expect(fs.readFileSync(binary)).toEqual(Buffer.from(state === 'empty' ? '' : `#!/bin/sh\necho executed > '${path.join(run.home, 'executed-existing')}'\necho 2.0.0-alpha.1\n`));
            expect(fs.existsSync(path.join(run.home, 'executed-existing'))).toBe(false);
            expect(fs.lstatSync(binary).isSymbolicLink()).toBe(state === 'symlink');
            if (state === 'symlink') expect(fs.readlinkSync(binary)).toBe(path.join(run.home, 'existing-2.x'));
          }
        });
        it('a stale 1.4 marker after replacement cannot downgrade the live 2.x binary', () => {
          const run = pick(afterGa, undefined, { current: '2.0.0-beta.2', stale: true });
          expect(run.status).toBe(0);
          expect(run.out).toContain('Found: myco/v2.1.0-beta.1');
          expect(run.out).not.toContain('Found: myco/v1.');
          const retry = pick(beforeGa, undefined, { current: '2.0.0-beta.1', stale: true });
          expect(retry.status).toBe(0);
          expect(retry.out).toContain('Found: myco/v2.0.0-beta.1');
        });
        it('never a release still being published: its binary or SHA256SUMS not yet attached', () => {
          for (const assets of [['SHA256SUMS'], [`myco-${TARGET}`], []]) {
            expect(pick([...afterGa, release('myco/v2.2.0', false, false, assets)], 'stable').out).toContain('Found: myco/v2.0.0');
          }
          // Another platform's binary is not this machine's.
          const other = TARGET.startsWith('darwin') ? 'myco-linux-x64' : 'myco-darwin-arm64';
          expect(pick([...afterGa, release('myco/v2.2.0', false, false, [other, 'SHA256SUMS'])], 'stable').out).toContain('Found: myco/v2.0.0');
        });
        it('fresh channels never fall back to 1.x; existing beta keeps its 1.x path', () => {
          const onlyOld = pick([release('myco/v1.4.8'), release('myco/v1.5.0-beta.1', true), release('myco/v2.0.0', false, true)], 'beta', { current: '1.4.7' });
          expect(onlyOld.status).toBe(0);
          expect(onlyOld.out).toContain('myco/v1.5.0-beta.1');
          const alpha = pick([release('myco/v1.4.8')], 'alpha');
          expect(alpha.status).toBe(1);
          expect(alpha.out).toContain('No eligible Myco 2.x release found on channel alpha');
          expect(alpha.out).toContain('https://github.com/goondocks-co/myco/releases');
          for (const channel of [undefined, 'stable', 'beta']) {
            const fresh = pick([release('myco/v1.4.9')], channel);
            expect(fresh.status).toBe(1);
            expect(fresh.out).not.toContain('Found: myco/v1.');
            expect(fresh.out).toContain(`channel ${channel ?? 'alpha'}`);
            expect(fresh.out).toContain('MYCO_CHANNEL=alpha');
          }
        });
        it('reaches GitHub over HTTPS and TLS 1.2 or newer only', () => {
          const log = path.join(tmp('myco-install-curl-'), 'calls');
          pick(afterGa, 'stable', { log, args: [] });
          const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
          expect(calls.length).toBe(3);
          for (const call of calls) expect(call).toContain('--proto =https --tlsv1.2 ');
        });
      });
    }
  });
});
