/**
 * Whose a session is, and the record that says so for as long as this machine is used (#2836).
 *
 * A session's state carries the answer while the session is here, so a hook of a session it knows reads nothing else.
 * State is pruned, expires and can be damaged, so the answer is written to one append-only record for each server
 * before anything of the session is: `[session, member]` a line, or `[session, null]` where it could not be told. The
 * first line of a session stands, whatever any clock says. Where that could not tell, `[session, member, 1]`, a person
 * saying it is theirs, does; it takes no session from anyone named before. A session the record does not list names nobody.
 */
import fs from 'node:fs';
import path from 'node:path';
import { withFileLockSync } from '../utils/lifecycle-lock.js';
import { ensureMemberDir, ensurePrivateFile, pathIsAbsent, readPrivateText, renameKept, reportSkippedPrivateFile } from './store.js';

/** The member a credential says it is; absent where it does not say (a sandbox's environment, a token given by hand). */
export interface Login { memberId?: string }

/** The member who captured a session; undefined where it names nobody, null where whose it is cannot be told. */
export type Owner = string | null | undefined;

/**
 * Whether what names `memberId` waits for that member: it goes only with a login that says it is theirs. One that does
 * not say whose it is waits here as another person's does, and so does everything named while nobody is signed in
 * (a `null` login), and what cannot be told (a `null` member) whoever is. What names nobody waits for nobody.
 */
export function waitsForAnother(memberId: Owner, login: Login | null): boolean {
  return memberId !== undefined && login?.memberId !== memberId;
}

/** The member id of a server's answer; undefined where it names none, so a missing one is never a name. */
export const answeredMember = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;

const OWNERS_DIRNAME = 'session-owners';
/** The record starts anew at this size, and the one before it is still read: about 25,000 sessions, the oldest dropped first. */
const OWNERS_MAX_BYTES = 1024 * 1024;

/** The record a spool's sessions are in, by the server its directory is for: `spool/d-<server>/<project>` or `pending/<server>/<repository>`. Null for one that is for no known server. */
function ownersFile(spoolDir: string): string | null {
  const dir = path.resolve(spoolDir);
  const server = /^(?:d-)?([0-9a-f]{16})$/.exec(path.basename(path.dirname(dir)))?.[1];
  return server === undefined ? null : path.join(dir, '../../..', OWNERS_DIRNAME, `${server}.log`);
}

/** The text of one file of the record; null where it cannot be read. */
function readOwners(file: string): string | null {
  try { return readPrivateText(file); }
  catch (error) {
    if (pathIsAbsent(file)) return '';
    reportSkippedPrivateFile('session owners', file, { reason: 'unreadable', detail: (error as Error).message });
    return null;
  }
}

/** What the record says of each session a caller asks about, read once for them all and only when first asked. A record or a line that cannot be read says it cannot be told. */
export function recordedOwners(spoolDir: string): (sessionId: string) => Owner {
  const file = ownersFile(spoolDir);
  let text: string | null | undefined;
  return (sessionId) => {
    if (file === null) return undefined;
    if (text === undefined) {
      // The newer first: one that starts anew in between has moved to where it is read next.
      const newer = readOwners(file), older = readOwners(`${file}.1`);
      text = newer === null || older === null ? null : older + newer;
    }
    if (text === null) return null;
    const key = `\n${JSON.stringify([sessionId]).slice(0, -1)},`;
    let owner: Owner;
    for (let at = text.indexOf(key); at !== -1; at = text.indexOf(key, at + 1)) {
      let line: unknown[] = [];
      try { line = JSON.parse(text.slice(at + 1, text.indexOf('\n', at + 1))); } catch { /* damaged: it cannot be told */ }
      const named = answeredMember(line[1]) ?? null;
      if (owner === undefined || (owner === null && line.length > 2)) owner = named;
    }
    return owner;
  };
}

/** Write down whose a session is, before anything of it is kept, and answer who the record says: whoever was written first. */
export function recordOwner(spoolDir: string, sessionId: string, owner: string | null, claimed = false): Owner {
  const file = ownersFile(spoolDir);
  if (file === null) return owner;
  ensureMemberDir(path.dirname(file), path.resolve(spoolDir, '../../../..'));
  ensurePrivateFile(file);
  const full = (): boolean => (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > OWNERS_MAX_BYTES;
  if (full()) {
    try { withFileLockSync(`${file}.lock`, () => { if (full()) renameKept(file, `${file}.1`); }); }
    catch { /* It grows until a later session can start it anew. */ }
  }
  // One write, closed at both ends, so a line cut short takes no other with it.
  fs.appendFileSync(file, `\n${JSON.stringify(claimed ? [sessionId, owner, 1] : [sessionId, owner])}\n`, { mode: 0o600 });
  return recordedOwners(spoolDir)(sessionId);
}
