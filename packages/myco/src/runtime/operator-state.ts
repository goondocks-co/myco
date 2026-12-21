import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { servingName } from '@goondocks/myco-shared/server-update';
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
  restart: z.boolean().optional(), failed: z.boolean().optional(), beforeSchema: z.number().int().nonnegative().optional(),
})).refine(job => job.program === null ? !job.cpuLimit && job.digest === null && job.release === job.servingRelease : job.digest !== null);
export type Binding = z.infer<typeof binding>;
export type Journal = z.infer<typeof journal>;

export const sameTarget = (held: Binding, current: OperatorTarget) =>
  JSON.stringify(target.parse(held)) === JSON.stringify(target.parse(current));

export function requireTarget(held: Binding, current: OperatorTarget) {
  if (!sameTarget(held, current)) {
    throw new Error('The operator binding no longer matches this deployment record. Check myco server status.');
  }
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
const INITIAL_RECOVERY_MS = 30 * 60_000;
const MAX_RECOVERY_MS = 24 * 60 * 60_000;

/** Each target keeps a retry schedule in its operator directory. Only detached retries wait. */
export function recoverySchedule(directory: (home: string) => string) {
  const recovery = localFile('operator-recovery.json', z.object({
    attempt: word, time: z.number(), delay: z.number().positive(),
  }), directory);

  return {
    delay(home: string, attempt: string) {
      const prior = recovery.read(home);
      const delay = prior?.attempt === attempt ? Math.min(MAX_RECOVERY_MS, prior.delay * 2) : INITIAL_RECOVERY_MS;
      recovery.write(home, { attempt, time: Date.now(), delay });
    },
    waiting(home: string, attempt?: string) {
      const prior = recovery.read(home);
      if (!prior || (attempt && prior.attempt !== attempt)) return false;
      const age = Date.now() - prior.time;
      return age >= 0 && age < prior.delay;
    },
    clear: recovery.clear,
  };
}

export function operatorState(kind: Target) {
  const operatorHome = (home: string) => serverProgramRoot(home, kind);
  const operatorProgram = (home: string, version: string) =>
    serverProgramPath(home, kind, version);

  const operatorRecovery = recoverySchedule(operatorHome);
  const operatorNotice = localFile('operator-notice.json', z.object({ message: word, blocked: word.optional(), paused: z.boolean().optional() }), operatorHome);
  const operatorKick = localFile('operator-kick.json', z.object({
    time: z.number(), pid: z.number().int().positive(), failed: z.boolean().optional(),
  }), operatorHome);
  const bootstrapFile = localFile('initial-update.json', local.extend({ owner: word, release: servingName, digest: word, beforeSchema: z.number().int().nonnegative() }), operatorHome);
  const bindingFile = localFile('operator.json', binding, operatorHome);
  const attemptFile = localFile('attempt.json', journal, operatorHome);

  const OPERATOR_LOG_LINES = 12;

  function operatorLog(home: string, event: string) {
    const file = path.join(operatorHome(home), 'operator.log');
    const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(1 - OPERATOR_LOG_LINES) : [];
    atomicWriteFileSync(file, [...previous, new Date().toISOString() + ' ' + event, ''].join('\n'), { mode: 0o600 });
  }

  function recoveryBlocked(home: string) {
    const notice = operatorNotice.read(home);
    if (notice?.paused) return true;
    return !!notice?.blocked && [attemptFile, bootstrapFile].some(file => fs.existsSync(file.file(home)) &&
      notice.blocked === journalDigest(file.file(home)));
  }

  const journalDigest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

  /** Keep unreadable evidence for a compatible program. */
  function readJournal<T>(file: { read(home: string): T; file(home: string): string }, home: string, mode: 'operator' | 'status'): T {
    try { return file.read(home); }
    catch (error) {
      const message = `recovery_needed. This Myco version cannot read the server update journal ${path.basename(file.file(home))}. Install the version that wrote it and run myco server update --target ${kind}.`;
      if (mode === 'operator' && !recoveryBlocked(home)) {
        const blocked = error instanceof SyntaxError || error instanceof z.ZodError ? journalDigest(file.file(home)) : undefined;
        operatorNotice.write(home, { message, blocked });
        operatorLog(home, message);
      }
      throw new UnreadableJournal(message, { cause: error });
    }
  }
  const readAttempt = (home: string, mode: 'operator' | 'status' = 'operator') => readJournal(attemptFile, home, mode);
  const readBootstrap = (home: string, mode: 'operator' | 'status' = 'operator') => readJournal(bootstrapFile, home, mode);

  /** The operator owns a separate version tree. Call under the target's operation lock. */
  function pruneOperatorPrograms(home: string, selected?: string, installed?: () => string | undefined) {
    if (kind === 'local' && (fs.existsSync(bootstrapFile.file(home)) || fs.existsSync(attemptFile.file(home)))) return;
    const root = operatorHome(home);
    const versions = versionsDir(root, process.platform, root);
    if (!fs.lstatSync(versions, { throwIfNoEntry: false })?.isDirectory()) return;
    const registered = installed?.();
    const live = attemptFile.read(home)?.release;
    for (const entry of fs.readdirSync(versions, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== live && entry.name !== selected && (releaseKey(entry.name) || entry.name === 'source') && operatorProgram(home, entry.name) !== registered) {
        fs.rmSync(path.join(versions, entry.name), { recursive: true });
      }
    }
  }
  const command = ['server', '__operator', ...(kind === 'local' ? ['local'] : [])];
  return { command, kind, operatorRecovery, operatorHome, operatorProgram, bootstrapFile, bindingFile, attemptFile, operatorNotice, operatorKick, operatorLog,
    recoveryBlocked, readAttempt, readBootstrap, pruneOperatorPrograms };
}

export const { operatorRecovery, pruneOperatorPrograms, operatorKick, bindingFile, attemptFile, operatorProgram, operatorNotice, readAttempt } = operatorState('cloudflare');

export const attemptPresent = (home: string) => [attemptFile, operatorState('local').attemptFile, operatorState('local').bootstrapFile]
  .some(file => fs.lstatSync(file.file(home), { throwIfNoEntry: false }) !== undefined);
