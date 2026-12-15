import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { hostReleaseTarget, releaseTarget, RELEASE_TARGETS } from '../packages/myco/scripts/release-targets.mjs';

/** The dashboard's own copies of React and its router and query packages: the test runner removes them before DOM tests, since a second React breaks hooks, so their absence is not a stale install. */
export const RUNNER_REMOVED_DASHBOARD_PACKAGES: string[] = ['react', 'react-dom', 'react-router-dom', 'react-router', '@tanstack/react-query', '@tanstack/query-core'];
export const installRoots: { directory: string; label: string; removable: string[] }[] = [
  { directory: '.', label: 'workspace', removable: [] },
  { directory: 'packages/myco-server/ui', label: 'dashboard', removable: RUNNER_REMOVED_DASHBOARD_PACKAGES },
];
export const excludedLockfiles: Record<string, string> = {
  'docs/package-lock.json': 'The documentation site is built separately; run npm ci --prefix docs before its scripts.',
};

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
interface LockEntry { version?: string; resolved?: string; integrity?: string; link?: boolean; optional?: boolean; os?: string[]; cpu?: string[]; libc?: string[] }
const readJson = (file: string): { engines: { node: string }; packages: Record<string, LockEntry> } => JSON.parse(fs.readFileSync(file, 'utf8'));

function command(tool: string, args: string[], options = {}) {
  return spawnSync(tool, args, { ...options, encoding: 'utf8', shell: process.platform === 'win32' && tool === 'npm' });
}

function requireTool(tool: string, remedy: string, args = ['--version']) {
  const result = command(tool, args);
  if (result.error || result.status !== 0) throw new Error(`${tool} is required. ${remedy}`);
  return result.stdout.trim();
}

function requireExecutable(tool: string, remedy: string) {
  const extensions = process.platform === 'win32' ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')] : [''];
  const available = (process.env.PATH ?? '').split(path.delimiter).some((directory) => extensions.some((extension) => {
    try { fs.accessSync(path.join(directory, tool + extension), fs.constants.X_OK); return true; }
    catch (error) {
      if (['ENOENT', 'EACCES', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
      throw error;
    }
  }));
  if (!available) throw new Error(`${tool} is required. ${remedy}`);
}

function versionParts(value: string) {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/.exec(value);
  if (!match) throw new Error(`Invalid Node.js version: ${value}`);
  return match.slice(1).map((part) => Number(part ?? 0));
}

export function checkTools(root: string, { target: targetName = hostReleaseTarget()?.name, uiOnly = false }: { target?: string; uiOnly?: boolean } = {}): void {
  const floor = readJson(path.join(root, 'packages/myco/package.json')).engines.node;
  if (!floor.startsWith('>=')) throw new Error(`Expected a minimum Node.js engines floor, found ${floor}.`);
  const minimum = versionParts(floor.slice(2).trim());
  const node = requireTool('node', `Install Node.js ${floor} with npm from https://nodejs.org/.`);
  const difference = versionParts(node).map((part, index) => part - minimum[index]).find((part) => part !== 0) ?? 0;
  if (difference < 0) {
    throw new Error(`Node.js ${floor} is required (found ${node}). Install it from https://nodejs.org/.`);
  }
  requireExecutable('npm', 'Install Node.js with npm from https://nodejs.org/.');
  if (uiOnly) return;
  const bun = requireTool('bun', 'Install Bun: curl -fsSL https://bun.sh/install | bash');
  const pin = fs.readFileSync(path.join(root, '.bun-version'), 'utf8').trim();
  if (bun !== pin && process.env.MYCO_BUN_NOTICE_SHOWN !== '1') console.error(`Notice: Bun ${bun} differs from .bun-version (${pin}); continuing.`);
  requireExecutable('bash', 'Install Bash with your package manager.');
  const target = releaseTarget(targetName ?? '');
  if (!target) throw new Error(`No release target for ${targetName ?? `${process.platform}-${process.arch}`}; choose one of ${RELEASE_TARGETS.map((one) => one.name).join(', ')}.`);
  // A target built without native artifacts compiles no SQLite library, so it needs no compiler.
  if (!target.native) return;
  const native = command('bash', [path.join(root, 'packages/myco/scripts/check-native-build-tools.sh'), target.name]);
  if (native.error) throw native.error;
  if (native.status !== 0) throw new Error(native.stderr.trim() || `Native tool check failed (exit ${native.status}).`);
}

function identity(entry: LockEntry) {
  return JSON.stringify([entry.version, entry.resolved, entry.integrity, entry.link === true]);
}

function allows(values: string[], current: string | undefined) {
  return !values.includes(`!${current}`) && ((current !== undefined && values.includes(current)) || values.includes('any') || values.every((value) => value.startsWith('!')));
}

let hostLibc: string | null | undefined;
function libc() {
  if (process.platform !== 'linux') return undefined;
  if (hostLibc === undefined) {
    const report = process.report.getReport() as { header: { glibcVersionRuntime?: string }; sharedObjects: string[] };
    hostLibc = report.header.glibcVersionRuntime ? 'glibc'
      : report.sharedObjects.some((file) => /(?:libc\.musl-|ld-musl-)/.test(file)) ? 'musl' : null;
  }
  return hostLibc;
}

const currentHost = { os: process.platform, cpu: process.arch, get libc() { return libc(); } };

function mayOmit(entry: LockEntry, host: NonNullable<Parameters<typeof staleReason>[1]>) {
  if (!entry.optional) return false;
  if (!entry.os && !entry.cpu && !entry.libc) return true;
  return (entry.os && !allows(entry.os, host.os))
    || (entry.cpu && !allows(entry.cpu, host.cpu))
    || (entry.libc && host.libc !== null && !allows(entry.libc, host.libc));
}

export function staleReason(root: string, host: { os: string; cpu: string; libc?: string | null } = currentHost, removable: string[] = []): string | null {
  const removed = new Set(removable.map((name) => `node_modules/${name}`));
  if (!fs.existsSync(path.join(root, 'node_modules'))) return 'packages missing';
  let installed;
  try { installed = readJson(path.join(root, 'node_modules/.package-lock.json')).packages; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return 'install record missing or invalid';
    throw error;
  }
  const locked = readJson(path.join(root, 'package-lock.json')).packages;
  if (!installed || !locked) return 'install record missing or invalid';
  for (const [name, entry] of Object.entries(locked)) {
    if (!name) continue;
    const present = installed[name];
    if (!present) {
      if (mayOmit(entry, host)) continue;
      return 'packages out of date';
    }
    if (identity(entry) !== identity(present)) return 'packages out of date';
    if (!fs.existsSync(path.join(root, name)) && !removed.has(name)) return 'packages out of date';
  }
  if (Object.keys(installed).some((name) => !locked[name])) return 'packages out of date';
  return null;
}

export function ensureDeps(root: string, uiOnly: boolean = false): void {
  for (const item of installRoots.filter((item) => !uiOnly || item.directory !== '.')) {
    const directory = path.resolve(root, item.directory);
    const reason = staleReason(directory, undefined, item.removable);
    if (!reason) continue;
    console.log(`${item.label} ${reason}; reinstalling`);
    const result = command('npm', ['ci'], { cwd: directory, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`npm ci failed for ${item.label} (exit ${result.status ?? result.signal}).`);
    const remaining = staleReason(directory, undefined, item.removable);
    if (remaining) throw new Error(`${item.label} installation is incomplete: ${remaining}. Check npm omit/optional settings.`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const targets = args.filter((arg) => arg.startsWith('--target=')).map((arg) => arg.slice('--target='.length));
    if (targets.length > 1 || args.some((arg) => arg !== '--ui' && !arg.startsWith('--target='))) throw new Error('Usage: node scripts/ensure-deps.ts [--ui] [--target=<release target>]');
    checkTools(repo, { ...(targets.length === 1 ? { target: targets[0] } : {}), uiOnly: args.includes('--ui') });
    ensureDeps(repo, args.includes('--ui'));
  } catch (error) {
    console.error(`Myco: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
