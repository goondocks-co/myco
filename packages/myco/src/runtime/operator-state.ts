import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { RELEASE_CHANNELS } from '@goondocks/myco-shared/member-protocol';
import { releaseKey } from '../../scripts/release-policy.mjs';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { versionBinaryPath, versionsDir } from '../../scripts/managed-paths.mjs';

const word = z.string().min(1);
const target = z.object({
  target: z.literal('cloudflare'), origin: word, account: word, database: word, databaseName: word, worker: word,
});
const binding = target.extend({
  fingerprint: word, generation: word, memberId: word, machineId: word, automaticPickup: z.boolean(),
  checked: z.number().optional(),
});
const journal = binding.extend({
  v: z.literal(1).default(1),
  id: word, attempt: z.string().uuid(), protocol: z.number().int(), release: word.refine(v => !!releaseKey(v)),
  channel: z.enum(RELEASE_CHANNELS), servingVersion: word, servingRelease: word,
  program: word.nullable(), digest: word.nullable(), candidate: word.optional(), cpuLimit: z.boolean().optional(),
}).refine(job => job.program === null ? !job.cpuLimit && job.digest === null && job.release === job.servingRelease : job.digest !== null);
export type Binding = z.infer<typeof binding>;
export type Journal = z.infer<typeof journal>;

export const operatorHome = (home: string) => path.join(home, 'server', 'cloudflare');
export const operatorProgram = (home: string, version: string) =>
  versionBinaryPath(operatorHome(home), process.platform, version, operatorHome(home));

function localFile<T>(name: string, schema: z.ZodType<T>, directory = operatorHome) {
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
export const operatorNotice = localFile('operator-notice.json', z.object({ message: word, blocked: word.optional() }));
export const operatorKick = localFile('operator-kick.json', z.object({
  time: z.number(), pid: z.number().int().positive(), failed: z.boolean().optional(),
}));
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

export const operatorRecovery = recoverySchedule(operatorHome);
export const bindingFile = localFile('operator.json', binding);
export const attemptFile = localFile('attempt.json', journal);
export const attemptPresent = (home: string) => fs.lstatSync(attemptFile.file(home), { throwIfNoEntry: false }) !== undefined;

export const sameTarget = (held: Binding, current: z.infer<typeof target>) =>
  JSON.stringify(target.parse(held)) === JSON.stringify(target.parse(current));

export function requireTarget(held: Binding, current: z.infer<typeof target>) {
  if (!sameTarget(held, current)) {
    throw new Error('The operator binding no longer matches this deployment record. Check myco server status.');
  }
}

const OPERATOR_LOG_LINES = 12;

export function operatorLog(home: string, event: string) {
  const file = path.join(operatorHome(home), 'operator.log');
  const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(1 - OPERATOR_LOG_LINES) : [];
  atomicWriteFileSync(file, [...previous, new Date().toISOString() + ' ' + event, ''].join('\n'), { mode: 0o600 });
}

const journalDigest = (home: string) => createHash('sha256').update(fs.readFileSync(attemptFile.file(home))).digest('hex');
export class UnreadableJournal extends Error {}
const recoveryMessage = 'recovery_needed. This Myco version cannot read the server update journal. Install the version that wrote it and run myco server update --target cloudflare.';

export function recoveryBlocked(home: string) {
  const blocked = operatorNotice.read(home)?.blocked;
  return !!blocked && fs.existsSync(attemptFile.file(home)) && blocked === journalDigest(home);
}

/** Keep unreadable evidence for a compatible program. Only a changed journal permits another detached attempt. */
export function readAttempt(home: string, mode: 'operator' | 'status' = 'operator') {
  try { return attemptFile.read(home); }
  catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    if (mode === 'status') throw new UnreadableJournal(recoveryMessage);
    if (!recoveryBlocked(home)) {
      operatorNotice.write(home, { message: recoveryMessage, blocked: journalDigest(home) });
      operatorLog(home, recoveryMessage);
    }
    throw new UnreadableJournal(recoveryMessage);
  }
}

/** The operator owns a separate version tree. Call under the Cloudflare operation lock. */
export function pruneOperatorPrograms(home: string) {
  const root = operatorHome(home);
  const versions = versionsDir(root, process.platform, root);
  if (!fs.lstatSync(versions, { throwIfNoEntry: false })?.isDirectory()) return;
  const live = attemptFile.read(home)?.release;
  for (const entry of fs.readdirSync(versions, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== live && releaseKey(entry.name)) {
      fs.rmSync(path.join(versions, entry.name), { recursive: true });
    }
  }
}
