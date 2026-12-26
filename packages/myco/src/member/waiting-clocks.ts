/**
 * How long each member's capture has waited on this machine for them to sign in, one file for each server.
 *
 * The wait is added up from one look to the next, never read off two dates: a clock set forward adds at most
 * `MAX_STEP_MS`, one set back adds nothing, and either way the wait goes on from there.
 */
import fs from 'node:fs';
import path from 'node:path';
import { withFileLockSync } from '../utils/lifecycle-lock.js';
import { deploymentKeyFor } from './registry.js';
import { ensureMemberDir, ensurePrivateFile, memberRoot, pathIsAbsent, readPrivateJson, reportSkippedPrivateFile, writePrivateFileAtomic } from './store.js';

const WAITS_DIRNAME = 'waiting-members';
const WAITS_VERSION = 1;
const WAITS_FILE = /^([0-9a-f]+)\.json$/;
/** The most one look adds to a wait. */
export const MAX_STEP_MS = 7 * 24 * 60 * 60 * 1000;
/** The least that is worth writing down: a look sooner after the last leaves the file as it is. */
const MIN_STEP_MS = 60 * 60 * 1000;

/** How long a member's capture had waited at `at`, the last look written down. */
export interface Wait { waited: number; at: number }
type Members = Record<string, Wait>;
interface Waits { version: typeof WAITS_VERSION; members: Members }

/** How long a wait has lasted at `now`. */
export const waitedBy = (wait: Wait, now: number): number => wait.waited + Math.min(Math.max(0, now - wait.at), MAX_STEP_MS);

/** A wait looked at again at `now`. */
export const lookedAt = (wait: Wait | undefined, now: number): Wait =>
  wait === undefined ? { waited: 0, at: now } : now >= wait.at && now - wait.at < MIN_STEP_MS ? wait : { waited: waitedBy(wait, now), at: now };

const waitsDir = (mycoHome: string): string => path.join(memberRoot(mycoHome), WAITS_DIRNAME);
const waitsPath = (deploymentKey: string, mycoHome: string): string => path.join(waitsDir(mycoHome), `${deploymentKey}.json`);

function readFile(file: string): Members {
  const read = readPrivateJson<Waits>(file);
  if (!read.ok && read.reason === 'missing') return {};
  if (read.ok && read.value?.version === WAITS_VERSION && read.value.members !== null && typeof read.value.members === 'object' && !Array.isArray(read.value.members)
    && Object.values(read.value.members).every((wait) => Number.isFinite(wait?.waited) && wait.waited >= 0 && Number.isFinite(wait.at))) return read.value.members;
  reportSkippedPrivateFile('waiting members', file, read.ok ? { reason: 'invalid' } : read);
  return {};
}

function changeFile(file: string, mycoHome: string, change: (members: Members) => Members): void {
  ensureMemberDir(path.dirname(file), mycoHome);
  const lock = `${file}.lock`;
  ensurePrivateFile(lock);
  withFileLockSync(lock, () => {
    const held = readFile(file);
    const members = change(held);
    if (JSON.stringify(members) !== JSON.stringify(held)) writePrivateFileAtomic(file, `${JSON.stringify({ version: WAITS_VERSION, members })}\n`);
  });
}

/** The clocks of one server. A file that cannot be read says none: the waits it held start over, and end nothing early. */
export const readWaits = (serverUrl: string, mycoHome: string): Members => readFile(waitsPath(deploymentKeyFor(serverUrl), mycoHome));

/** Change one server's clocks under their lock. */
export const changeWaits = (serverUrl: string, mycoHome: string, change: (members: Members) => Members): void =>
  changeFile(waitsPath(deploymentKeyFor(serverUrl), mycoHome), mycoHome, change);

/** Clear the clocks of every server but `serverUrls`, the ones this machine keeps capture for: they count nothing. */
export function clearOtherWaits(serverUrls: readonly string[], mycoHome: string): void {
  const kept = new Set(serverUrls.map(deploymentKeyFor));
  let names: string[];
  try { names = fs.readdirSync(waitsDir(mycoHome)); }
  catch (error) {
    if (!pathIsAbsent(waitsDir(mycoHome))) throw error;
    return;
  }
  for (const name of names) {
    const key = WAITS_FILE.exec(name)?.[1];
    if (key === undefined || kept.has(key)) continue;
    const file = waitsPath(key, mycoHome);
    if (Object.keys(readFile(file)).length > 0) changeFile(file, mycoHome, () => ({}));
  }
}

/** A member signed in: their capture there waits for nobody. */
export function memberSignedIn(serverUrl: string, memberId: string, mycoHome: string): void {
  if (readWaits(serverUrl, mycoHome)[memberId] === undefined) return;
  changeWaits(serverUrl, mycoHome, ({ [memberId]: _, ...others }) => others);
}
