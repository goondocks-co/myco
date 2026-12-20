import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { testExecHelper } from './test-service-exec.ts';

const REGISTRY_NAME = '.test-processes';
const PROCESS_QUERY_TIMEOUT_MS = 15_000;
const PROCESS_EXIT_TIMEOUT_MS = 10_000;

function windowsProcess(pid: number, action = '$p.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()') {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('Test process PID must be positive');
  const command = `$ErrorActionPreference = 'Stop'; try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}) } catch [System.ArgumentException] { exit 0 }; try { $null = $p.Handle; ${action} } finally { $p.Dispose() }`;
  const result = spawnSync(process.env.MYCO_TEST_PWSH_EXECUTABLE ?? 'pwsh', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: PROCESS_QUERY_TIMEOUT_MS });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Windows test process operation failed for PID ${pid} (exit ${result.status}): ${result.stderr}`);
  return result.stdout.trim();
}

function windowsIdentity(pid: number) {
  const identity = windowsProcess(pid);
  if (identity && !/^\d+$/.test(identity)) throw new Error('Invalid Windows test process identity');
  return identity || null;
}

let identityReader = windowsIdentity;

export function useTestProcessIdentityReader(reader?: (pid: number) => string | null): () => void {
  const previous = identityReader;
  identityReader = reader ?? windowsIdentity;
  return () => { identityReader = previous; };
}

// Registration either records the live child or stops that child before failing.
export function registerTestProcess(child: { pid?: number; kill(signal: NodeJS.Signals): unknown }, root: string | undefined = process.env.MYCO_TEST_RUN_ROOT): void {
  if (process.platform !== 'win32' || !child.pid) return;
  const pid = child.pid;
  try {
    if (!root) throw new Error('Test process registration requires a run root');
    const identity = identityReader(pid);
    if (identity === null) {
      try { process.kill(pid, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; throw error; }
      throw new Error(`Cannot register live Windows test process PID ${pid}`);
    }
    const dir = path.join(root, REGISTRY_NAME);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${pid}.json`);
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ pid, identity }));
    fs.renameSync(temporary, file);
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
}

export function stopRegisteredTestProcesses(root: string | undefined = process.env.MYCO_TEST_RUN_ROOT): void {
  if (process.platform === 'win32') {
    if (!root) throw new Error('Test process cleanup requires a run root');
    const dir = path.join(root, REGISTRY_NAME);
    let files: string[];
    try { files = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; files = []; }
    const errors = [];
    for (const file of files) {
      try {
        const record: unknown = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        if (!record || typeof record !== 'object' || !('pid' in record) || typeof record.pid !== 'number'
          || !('identity' in record) || typeof record.identity !== 'string' || !/^\d+$/.test(record.identity)) throw new Error('Invalid registered Windows process identity');
        // Handle acquisition precedes identity validation and termination.
        windowsProcess(record.pid, `if ($p.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() -eq '${record.identity}') { $p.Kill($true); if (!$p.WaitForExit(${PROCESS_EXIT_TIMEOUT_MS})) { throw 'Test process did not exit' } }`);
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Windows test process cleanup failed');
    return;
  }
}

export function stopTestProcessGroup(pid: number, signal: NodeJS.Signals, root: string | undefined = process.env.MYCO_TEST_RUN_ROOT): void {
  if (process.platform === 'win32') return stopRegisteredTestProcesses(root);
  try { process.kill(-pid, signal); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return;
    // Darwin also returns EPERM for a group containing only unreaped zombies.
    if (code === 'EPERM' && process.platform === 'darwin' && !processSample(pid, 'live-group')) return;
    throw error;
  }
}

function processSample(pid: number, field: 'rss' | 'state' | 'pgid' | 'command' | 'live-group', override?: string) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('Test process PID must be positive');
  const native = process.platform === 'darwin' && !override;
  const command = override ?? (native ? testExecHelper('process-info', 'test-process-info.c', ['-lproc']) : 'ps');
  const format = { rss: 'rss=', state: 'stat=', pgid: 'pgid=', command: 'command=', 'live-group': '' }[field];
  const args = native ? [String(pid), ...(field === 'rss' ? [] : [field])] : ['-o', format, '-p', String(pid)];
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: PROCESS_QUERY_TIMEOUT_MS });
  if (result.error) throw result.error;
  if (field === 'state' && result.status === 1 && !result.stdout.trim() && !result.stderr.trim()) return null;
  if (result.status !== 0) throw new Error(`Test process ${field} probe failed for PID ${pid} (exit ${result.status}): ${result.stderr}`);
  return result.stdout.trim();
}

export function readTestPeakRssKiB(): number {
  if (process.platform !== 'darwin' || !process.versions.bun) return process.resourceUsage().maxRSS;

  // Darwin Bun reports physical footprint. The test monitor samples resident pages.
  const { dlopen, ptr }: typeof import('bun:ffi') = import.meta.require('bun:ffi');
  const libc = dlopen('libSystem.dylib', { getrusage: { args: ['i32', 'ptr'], returns: 'i32' } });
  try {
    // Darwin LP64 rusage has two timevals followed by 14 longs, starting with ru_maxrss in bytes.
    const RUSAGE_SELF = 0;
    const MAX_RSS_INDEX = 4;
    const usage = new BigInt64Array(MAX_RSS_INDEX + 14);
    if (libc.symbols.getrusage(RUSAGE_SELF, ptr(usage)) !== 0) throw new Error('Cannot read test process peak RSS');
    return Number(usage[MAX_RSS_INDEX]) / 1024;
  } finally {
    libc.close();
  }
}

export function readTestProcessRssKiB(pid: number): number {
  const rss = Number(processSample(pid, 'rss'));
  if (!Number.isFinite(rss) || rss < 0) throw new Error('Invalid test RSS sample');
  return rss;
}

export function readTestProcessGroupId(pid: number): number {
  const group = Number(processSample(pid, 'pgid'));
  if (!Number.isInteger(group) || group <= 0) throw new Error('Invalid test process group');
  return group;
}

export function readTestProcessState(pid: number, override?: string): string | null {
  return processSample(pid, 'state', override) || null;
}

export function readTestProcessTable(): Map<number, { ppid: number; pgid: number; started: string }> {
  const command = process.platform === 'darwin' ? testExecHelper('process-info', 'test-process-info.c', ['-lproc']) : 'ps';
  const args = process.platform === 'darwin' ? ['list'] : ['-axo', 'pid=,ppid=,pgid=,lstart='];
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: PROCESS_QUERY_TIMEOUT_MS });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Test process table failed (exit ${result.status}): ${result.stderr}`);
  const table: ReturnType<typeof readTestProcessTable> = new Map();
  for (const line of result.stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (match) table.set(Number(match[1]), { ppid: Number(match[2]), pgid: Number(match[3]), started: match[4].replace(/\s+/g, ' ') });
  }
  return table;
}

export function readTestProcessCommands(pids: number[]): string {
  const table = readTestProcessTable();
  return pids.flatMap((pid) => {
    const row = table.get(pid);
    if (!row) return [];
    const args = processSample(pid, 'command')!;
    const command = process.platform === 'darwin' ? args.replace(/^\d+\s*/, '') : args;
    return [`${pid} ${row.ppid} ${row.pgid} ${command}`];
  }).join('\n');
}
