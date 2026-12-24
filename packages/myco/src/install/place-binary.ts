/**
 * Putting a Myco executable where something will run it.
 *
 * Two ways a placed binary fails, each silent until something runs it:
 *
 *   - **A signature the kernel refuses.** Bun's ad hoc signature on a Darwin
 *     build can fail `codesign --verify` on newer macOS, and the kernel then
 *     kills the program at exec (`Code Signature Invalid`). A capture hook that
 *     runs it captures nothing. {@link readyExecutable} judges a file by running
 *     it, and signs it ad hoc again (keeping its entitlements, as the build
 *     does) only when its own signature does not verify.
 *   - **Bytes that are not all there.** A copy written over the running path,
 *     or renamed before it reached the disk, is a different program from the
 *     one verified. {@link placeExecutable} writes a temporary file beside the
 *     destination, syncs it, then renames it over the destination.
 *
 * A LaunchAgent's restart of a replaced program is a third failure, and is not
 * the file's: see `reloadServiceDetached` in `server/service.ts`.
 */
import { spawnSync } from '@goondocks/myco-shared/child-process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function binarySha256(binary: string): string {
  return createHash('sha256').update(fs.readFileSync(binary)).digest('hex');
}

/** Longest a program is given to answer `--version`. */
const PROGRAM_PROBE_TIMEOUT_MS = 30_000;

/** Whether a program runs, or why it does not. */
export type ProgramProbe = { runs: true } | { runs: false; detail: string; error?: Error };

/** A placed executable failed its readiness check. */
export class ExecutableVerificationError extends Error {}

/** Runs one command to completion, with what it printed; the default is the real platform, a test passes its own. */
export type CommandRun = (command: string, args: readonly string[]) => { status: number | null; signal?: NodeJS.Signals | null; error?: Error; output?: string };

const platformRun: CommandRun = (command, args) => {
  const result = spawnSync(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: PROGRAM_PROBE_TIMEOUT_MS });
  return {
    status: result.status,
    signal: result.signal,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    ...(result.error === undefined ? {} : { error: result.error }),
  };
};

const failed = (result: ReturnType<CommandRun>): string | null => {
  if (result.error !== undefined) return result.error.message;
  if (result.status === 0) return null;
  return result.signal !== null && result.signal !== undefined ? `ended by ${result.signal}` : `exited ${result.status}`;
};

/**
 * Whether the program at `file` runs: the kernel accepts its signature and it
 * answers `--version`.
 */
export function programRuns(file: string, run: CommandRun = platformRun): ProgramProbe {
  const result = run(file, ['--version']);
  const why = failed(result);
  return why === null ? { runs: true } : { runs: false, detail: why, ...(result.error ? { error: result.error } : {}) };
}

/**
 * Make `file` a program this machine runs, or say why it is not.
 *
 * On macOS the signature must pass `codesign --verify --strict`. One that does
 * not is signed ad hoc again, keeping its entitlements and identifier, and
 * verified again, but only when it is ad hoc or absent: a certificate's
 * signature that does not verify is refused, never replaced. A signature that
 * verifies is never replaced. Windows requires support for the installed service task action.
 */
export function readyExecutable(file: string, platform: NodeJS.Platform = process.platform, run: CommandRun = platformRun): ProgramProbe {
  if (platform === 'win32') {
    const result = run(file, ['service-run', '--check']);
    if (result.error) return { runs: false, error: result.error, detail: 'Cannot launch ' + file + ' (' + result.error.message +
      '). Check access to the program and retry the update.' };
    const why = failed(result);
    return why === null && result.output?.trim() === 'service-run' ? { runs: true }
      : { runs: false, detail: 'The selected program ' + file + ' cannot start Windows service tasks' +
          (why ? ' (' + why + ')' : '') + '. Choose a release with service-run support.' };
  }
  const signature = platform === 'darwin' ? run('codesign', ['--verify', '--strict', file]) : undefined;
  if (signature?.error) return { runs: false, detail: signature.error.message, error: signature.error };
  if (signature !== undefined && failed(signature) !== null) {
    const description = run('codesign', ['-dv', file]);
    if (description.error) return { runs: false, detail: description.error.message, error: description.error };
    const shown = description.output ?? '';
    if (!/^Signature=adhoc$/m.test(shown) && !/not signed at all/.test(shown)) {
      return { runs: false, detail: 'its signature does not verify, and it is not an ad hoc signature this machine may make again' };
    }
    const signed = run('codesign', ['--force', '--sign', '-', '--preserve-metadata=entitlements,identifier', file]);
    const verified = failed(signed) === null ? run('codesign', ['--verify', '--strict', file]) : signed;
    const signing = failed(verified);
    if (signing !== null) return { runs: false, detail: `its signature does not verify and could not be signed again (${signing})`, ...(verified.error ? { error: verified.error } : {}) };
  }
  return programRuns(file, run);
}

/**
 * Flush a file to disk. It is opened for writing, which Windows requires of a
 * flush; there the flush is best effort, since the rename alone is what a
 * reader sees.
 */
function syncFile(file: string, platform: NodeJS.Platform): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r+');
    fs.fsyncSync(fd);
  } catch (err) {
    if (platform !== 'win32') throw err;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Flush a directory's entries to disk, where the platform can open a directory for it. */
function syncDirectory(dir: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    /* a directory that cannot be opened for it is left as it is */
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** How many times Windows is asked again while something still holds a file, waiting a little longer each time (about 1.4 s in all). */
const HELD_RETRIES = 7;
const HELD_WAIT_MS = 50;

/**
 * Do `work`, again on Windows while it fails: a scanner opens a program as it is written, and the program of a process
 * that just ended stays held for a moment. Its last failure stands.
 */
function onceReleased(work: () => void, platform: NodeJS.Platform): void {
  for (let attempt = 0; ; attempt += 1) {
    try { work(); return; }
    catch (error) {
      if (platform !== 'win32' || attempt >= HELD_RETRIES) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HELD_WAIT_MS * (attempt + 1));
    }
  }
}

/**
 * Remove the folder a placement worked in. Windows can hold it for a moment after a program in it has run, and Bun
 * ignores `rmSync`'s own retry options. One that stays held is left behind: by then the placement has its own answer,
 * and what is left over never changes it.
 */
function removeStaging(staging: string, platform: NodeJS.Platform): void {
  try { onceReleased(() => fs.rmSync(staging, { recursive: true, force: true }), platform); } catch { /* left for the system */ }
}

/**
 * Put the executable at `src` at `dest`, which may be running.
 *
 * The bytes go to a temporary file beside `dest`, are made executable and
 * synced to disk, and replace `dest` by one rename, so `dest` is always either
 * the program it held or the whole new one. `move` renames `src` there rather than
 * copying it. `ready`, when given, must pass on the temporary file first; a
 * refusal leaves `dest` untouched. Throws on any failure to place it, with the
 * temporary file removed where the system allows; with `move`, `src` is gone
 * either way.
 */
export function placeExecutable(
  src: string,
  dest: string,
  options: { platform?: NodeJS.Platform; move?: boolean; ready?: (file: string) => ProgramProbe } = {},
): void {
  const platform = options.platform ?? process.platform;
  const dir = path.dirname(dest);
  // The temporary file keeps the destination's name, in a directory of its own
  // beside it: an ad hoc signature made on it takes its identifier from the name.
  fs.mkdirSync(dir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(dir, '.myco-place-'));
  const tmp = path.join(staging, path.basename(dest));
  try {
    if (options.move === true) onceReleased(() => fs.renameSync(src, tmp), platform); else fs.copyFileSync(src, tmp);
    if (platform !== 'win32') fs.chmodSync(tmp, 0o755);
    syncFile(tmp, platform);
    const probe = options.ready?.(tmp);
    if (probe !== undefined && !probe.runs) {
      if (probe.error && (probe.error as NodeJS.ErrnoException).code !== 'ETIMEDOUT') throw probe.error;
      throw new ExecutableVerificationError(`${src} does not run on this machine: ${probe.detail}`);
    }
    onceReleased(() => fs.renameSync(tmp, dest), platform);
  } finally { removeStaging(staging, platform); }
  if (platform !== 'win32') syncDirectory(dir);
}
