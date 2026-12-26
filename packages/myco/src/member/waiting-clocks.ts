/** Since when each member's capture has waited on this machine for them to sign in, one file for each server. */
import path from 'node:path';
import { withFileLockSync } from '../utils/lifecycle-lock.js';
import { deploymentKeyFor } from './registry.js';
import { ensureMemberDir, ensurePrivateFile, memberRoot, readPrivateJson, reportSkippedPrivateFile, writePrivateFileAtomic } from './store.js';

const WAITS_DIRNAME = 'waiting-members';
const WAITS_VERSION = 1;

/** Since when each member's capture has waited for them to sign in at one server. */
interface Waits { version: typeof WAITS_VERSION; members: Record<string, { since: number }> }

const waitsPath = (serverUrl: string, mycoHome: string): string => path.join(memberRoot(mycoHome), WAITS_DIRNAME, `${deploymentKeyFor(serverUrl)}.json`);

/** The clocks of one server. A file that cannot be read says none: the waits it held start over, and end nothing early. */
export function readWaits(serverUrl: string, mycoHome: string): Waits['members'] {
  const file = waitsPath(serverUrl, mycoHome);
  const read = readPrivateJson<Waits>(file);
  if (!read.ok && read.reason === 'missing') return {};
  if (read.ok && read.value?.version === WAITS_VERSION && read.value.members !== null && typeof read.value.members === 'object'
    && Object.values(read.value.members).every((wait) => Number.isFinite(wait?.since))) return read.value.members;
  reportSkippedPrivateFile('waiting members', file, read.ok ? { reason: 'invalid' } : read);
  return {};
}

/** Change one server's clocks under their lock. */
export function changeWaits(serverUrl: string, mycoHome: string, change: (members: Waits['members']) => Waits['members']): void {
  const file = waitsPath(serverUrl, mycoHome);
  ensureMemberDir(path.dirname(file), mycoHome);
  const lock = `${file}.lock`;
  ensurePrivateFile(lock);
  withFileLockSync(lock, () => {
    const held = readWaits(serverUrl, mycoHome);
    const members = change(held);
    if (JSON.stringify(members) !== JSON.stringify(held)) writePrivateFileAtomic(file, `${JSON.stringify({ version: WAITS_VERSION, members })}\n`);
  });
}

/** A member signed in: their capture there waits for nobody. */
export function memberSignedIn(serverUrl: string, memberId: string, mycoHome: string): void {
  if (readWaits(serverUrl, mycoHome)[memberId] === undefined) return;
  changeWaits(serverUrl, mycoHome, ({ [memberId]: _, ...others }) => others);
}
