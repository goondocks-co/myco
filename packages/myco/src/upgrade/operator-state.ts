import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { RELEASE_CHANNELS } from '@goondocks/myco-shared/member-protocol';
import { releaseKey } from '../../scripts/release-policy.mjs';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { versionBinaryPath } from '../install/managed-binary.js';
import type { operatorTarget } from '../server/cloudflare-operator.js';

const word = z.string().min(1);
const target = z.object({
  target: z.literal('cloudflare'), origin: word, account: word, database: word, databaseName: word, worker: word,
});
const binding = target.extend({
  fingerprint: word, generation: word, memberId: word, machineId: word, automaticPickup: z.boolean(),
  checked: z.number().optional(),
});
const journal = binding.extend({
  id: word, attempt: z.string().uuid(), protocol: z.number().int(), release: word.refine(v => !!releaseKey(v)),
  channel: z.enum(RELEASE_CHANNELS), servingVersion: word, servingRelease: word,
  program: word, digest: word, candidate: word.optional(), cpuLimit: z.boolean().optional(),
});
export type Binding = z.infer<typeof binding>;
export type Journal = z.infer<typeof journal>;

export const operatorHome = (home: string) => path.join(home, 'server', 'cloudflare');
export const operatorProgram = (home: string, version: string) =>
  versionBinaryPath(operatorHome(home), process.platform, version, operatorHome(home));

function localFile<T>(name: string, schema: z.ZodType<T>) {
  const file = (home: string) => path.join(operatorHome(home), name);
  return {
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
export const operatorNotice = localFile('operator-notice.json', z.object({ message: word }));
export const bindingFile = localFile('operator.json', binding);
export const attemptFile = localFile('attempt.json', journal);

export function requireTarget(held: Binding, current: ReturnType<typeof operatorTarget>) {
  if (JSON.stringify(target.parse(held)) !== JSON.stringify(target.parse(current))) {
    throw new Error('The operator binding no longer matches this deployment record. Check myco server status.');
  }
}
