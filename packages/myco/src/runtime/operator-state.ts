import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { presenceOf } from '../utils/process-presence.js';
import { RELEASE_CHANNELS } from '@goondocks/myco-shared/member-protocol';
import { releaseKey } from '../../scripts/release-policy.mjs';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { versionsDir } from '../../scripts/managed-paths.mjs';
import { serverProgramPath, serverProgramRoot } from '../paths/server-program.js';

const word = z.string().min(1);
const cloudflare = z.object({
  target: z.literal('cloudflare'), origin: word, account: word, database: word, databaseName: word, worker: word,
});
const local = z.object({ target: z.literal('local'), origin: word, volume: word, deployment: word });
const target = z.discriminatedUnion('target', [cloudflare, local]);
export type OperatorTarget = z.infer<typeof target>;
export type Target = OperatorTarget['target'];
const binding = target.and(z.object({
  fingerprint: word, generation: word, memberId: word, machineId: word, automaticPickup: z.boolean(),
  checked: z.number().optional(),
}));
const journal = binding.and(z.object({
  v: z.literal(1).default(1),
  id: word, attempt: z.string().uuid(), protocol: z.number().int(), release: word.refine(v => !!releaseKey(v)),
  channel: z.enum(RELEASE_CHANNELS), servingVersion: word, servingRelease: word,
  program: word.nullable(), digest: word.nullable(), cpuLimit: z.boolean().optional(),
  /** A person ran this update by hand on this machine, whoever or whatever requested it. */
  byHand: z.boolean().optional(),
  restart: z.boolean().optional(), failed: z.boolean().optional(), beforeSchema: z.number().int().nonnegative().optional(),
})).refine(job => job.program === null ? !job.cpuLimit && job.digest === null && job.release === job.servingRelease : job.digest !== null);
export type Binding = z.infer<typeof binding>;
export type Journal = z.infer<typeof journal>;

export const sameTarget = (held: OperatorTarget, current: OperatorTarget) =>
  JSON.stringify(target.parse(held)) === JSON.stringify(target.parse(current));

export function requireTarget(held: OperatorTarget, current: OperatorTarget) {
  if (!sameTarget(held, current)) {
    throw new Error('The operator binding no longer matches this deployment record. Check myco server status.');
  }
}

const holds = (held: Binding) => [held.fingerprint, held.generation, held.memberId, held.machineId];
/** Whether two readings name the same hold on the same server; how it is kept, and when it last looked, may differ. */
export const sameBinding = (held: Binding, current: Binding | null): boolean =>
  current !== null && sameTarget(held, current) && JSON.stringify(holds(held)) === JSON.stringify(holds(current));

/** What a person said yes for is no longer what this machine updates. */
export class ConfirmedServerChanged extends Error {
  constructor(rest = 'Nothing was updated.') { super(`the server this machine updates was changed or set up again after you were asked. ${rest}`); }
}

export class UnreadableJournal extends Error {}
function localFile<T>(name: string, schema: z.ZodType<T>, directory: (home: string) => string) {
  const file = (home: string) => path.join(directory(home), name);
  return {
    file,
    read(home: string) {
      try { return schema.parse(JSON.parse(fs.readFileSync(file(home), 'utf8'))); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    write(home: string, value: T) {
      atomicWriteFileSync(file(home), JSON.stringify(schema.parse(value)), { mode: 0o600, durable: true });
    },
    clear(home: string) { fs.rmSync(file(home), { force: true }); },
  };
}
const handoffId = z.string().uuid();
const replacementRoot = (home: string) => path.join(serverProgramRoot(home, 'local'), 'handoffs');

export function localHandoff(home: string, id: string) {
  const root = path.join(replacementRoot(home), handoffId.parse(id));
  const file = localFile('handoff.json', local.extend({
    parent: z.number().int().positive(), release: word, digest: word, protocol: z.number().int(), expected: word,
  }), () => root);
  return {
    root, read: () => file.read(home), write: (value: Parameters<typeof file.write>[1]) => file.write(home, value),
    clear() {
      try { fs.rmSync(root, { recursive: true, force: true }); }
      catch (error) { console.warn('Could not remove local update handoff:', error); }
    },
  };
}

export function pruneLocalHandoffs(home: string) {
  const root = replacementRoot(home);
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Could not list local update handoffs:', error);
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !handoffId.safeParse(entry.name).success) continue;
    try {
      const handoff = localHandoff(home, entry.name);
      const saved = handoff.read();
      if (!saved || presenceOf(saved.parent) === 'absent') handoff.clear();
    } catch (error) { console.warn('Could not inspect local update handoff:', error); }
  }
}

const INITIAL_RECOVERY_MS = 30 * 60_000;
const MAX_RECOVERY_MS = 24 * 60 * 60_000;

/** Each target keeps a retry schedule in its operator directory. Only detached retries wait. */
export function recoverySchedule(directory: (home: string) => string) {
  const recovery = localFile('operator-recovery.json', z.object({
    attempt: word, time: z.number(), delay: z.number().positive(),
  }), directory);

  return {
    delay(home: string, attempt: string, first = INITIAL_RECOVERY_MS) {
      const prior = recovery.read(home);
      const delay = prior?.attempt === attempt ? Math.min(MAX_RECOVERY_MS, Math.max(first, prior.delay * 2)) : first;
      recovery.write(home, { attempt, time: Date.now(), delay });
    },
    waiting(home: string, attempt?: string, longest = Infinity) {
      const prior = recovery.read(home);
      if (!prior || (attempt && prior.attempt !== attempt)) return false;
      const age = Date.now() - prior.time;
      return age >= 0 && age < Math.min(longest, prior.delay);
    },
    /** Whether the pause of this attempt was set at `time` or later. */
    setSince(home: string, attempt: string, time: number) {
      const prior = recovery.read(home);
      return prior?.attempt === attempt && prior.time >= time;
    },
    clear: recovery.clear,
  };
}

export function operatorState(kind: Target) {
  const operatorHome = (home: string) => serverProgramRoot(home, kind);
  const operatorProgram = (home: string, version: string) =>
    serverProgramPath(home, kind, version);

  const operatorRecovery = recoverySchedule(operatorHome);
  const operatorNotice = localFile('operator-notice.json', z.object({ message: word, blocked: word.optional() }), operatorHome);
  const operatorKick = localFile('operator-kick.json', z.object({
    time: z.number(), pid: z.number().int().positive(), failed: z.boolean().optional(),
  }), operatorHome);
  const bindingFile = localFile('operator.json', binding, operatorHome);
  const operatorPath = localFile('operator-path.json', z.object({ path: word }), operatorHome);
  const stagedProgram = (release: string) => localFile('staged.json', z.object({ attempt: word, digest: word }),
    home => path.dirname(operatorProgram(home, release)));
  const attemptFile = localFile('attempt.json', journal, operatorHome);

  const OPERATOR_LOG_LINES = 12;

  function operatorLog(home: string, event: string) {
    const file = path.join(operatorHome(home), 'operator.log');
    const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(1 - OPERATOR_LOG_LINES) : [];
    atomicWriteFileSync(file, [...previous, new Date().toISOString() + ' ' + event, ''].join('\n'), { mode: 0o600 });
  }

  /** Keep the `PATH` of a run that a person started and that reached the provider. */
  /** A project's own tools, or a folder any user can write to, must not run later while nobody watches. */
  const lasting = (folder: string) => {
    if (!path.isAbsolute(folder) || folder.split(path.sep).includes('node_modules')) return false;
    try {
      const found = fs.statSync(folder);
      return found.isDirectory() && (process.platform === 'win32' || (found.mode & 0o002) === 0);
    } catch {
      // A folder that cannot be read now is no place to look for tools later.
      return false;
    }
  };

  const rememberPath = (home: string) => {
    const folders = (process.env.PATH ?? '').split(path.delimiter).filter(lasting);
    if (folders.length > 0) operatorPath.write(home, { path: folders.join(path.delimiter) });
  };

  /** A desktop app or a service starts an unattended run with a short `PATH`: look where that person's tools were first. */
  function restorePath(home: string) {
    let known;
    try { known = operatorPath.read(home)?.path; }
    catch (error) { console.warn('Could not read where this machine’s update tools are:', error); }
    if (!known) return;
    process.env.PATH = [...new Set([known, process.env.PATH ?? ''].flatMap(value => value.split(path.delimiter)).filter(Boolean))].join(path.delimiter);
  }

  function recoveryBlocked(home: string) {
    const notice = operatorNotice.read(home);
    return !!notice?.blocked && fs.existsSync(attemptFile.file(home)) && notice.blocked === journalDigest(attemptFile.file(home));
  }

  const journalDigest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

  /** Keep unreadable evidence for a compatible program. */
  function readAttempt(home: string, mode: 'operator' | 'status' = 'operator') {
    const file = attemptFile.file(home);
    try { return attemptFile.read(home); }
    catch (error) {
      const message = `recovery_needed. This Myco version cannot read the server update journal ${path.basename(file)}. Install the version that wrote it and run myco server update --target ${kind}.`;
      if (mode === 'operator' && !recoveryBlocked(home)) {
        const blocked = error instanceof SyntaxError || error instanceof z.ZodError ? journalDigest(file) : undefined;
        operatorNotice.write(home, { message, blocked });
        operatorLog(home, message);
      }
      throw new UnreadableJournal(message, { cause: error });
    }
  }

  /** The operator owns a separate version tree. Call under the target's operation lock. */
  function pruneOperatorPrograms(home: string, selected?: string, installed?: () => string | undefined) {
    if (fs.existsSync(attemptFile.file(home))) return;
    const root = operatorHome(home);
    const versions = versionsDir(root, process.platform, root);
    if (!fs.lstatSync(versions, { throwIfNoEntry: false })?.isDirectory()) return;
    const registered = installed?.();
    for (const entry of fs.readdirSync(versions, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== selected && (releaseKey(entry.name) || entry.name === 'source') && operatorProgram(home, entry.name) !== registered) {
        fs.rmSync(path.join(versions, entry.name), { recursive: true });
      }
    }
  }
  const command = ['server', '__operator', ...(kind === 'local' ? ['local'] : [])];
  return { command, kind, operatorRecovery, operatorHome, operatorProgram, stagedProgram, bindingFile, attemptFile, operatorNotice, operatorKick, operatorLog,
    rememberPath, restorePath, recoveryBlocked, readAttempt, pruneOperatorPrograms };
}
