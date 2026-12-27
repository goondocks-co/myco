/**
 * Where a repository on this machine sent before it was connected to another server (`<home>/member/left-behind.json`).
 *
 * The binding's writer and its removal record it here under the registry lock, so every way a repository changes its
 * server is covered. A record stays until the repository sends to that server again, nothing of the person's is left
 * there, or the person says it is dealt with. Only a terminal is told (`cli/left-behind.ts`): no hook prints a record,
 * and no request, report or log carries one.
 */
import path from 'node:path';
import { ensureMemberDir, memberRoot, readPrivateJson, reportSkippedPrivateFile, writePrivateFileAtomic } from './store.js';

const LEFT_BEHIND_VERSION = 1;

/** One repository's connection that ended: the server, the project, and who was signed in there. */
export interface EndedConnection {
  /** The repository's canonical identity on this machine. */
  identity: string;
  /** The folder as the person knows it. */
  root: string;
  serverUrl: string;
  projectId: string;
  memberId?: string;
}
interface LeftBehindRecord extends EndedConnection {
  /** Whether the repository has been connected to another server since. */
  replaced: boolean;
}

export const leftBehindPath = (mycoHome: string): string => path.join(memberRoot(mycoHome), 'left-behind.json');

const isRecord = (value: unknown): value is LeftBehindRecord => {
  const { identity, root, serverUrl, projectId, memberId, replaced } = (value ?? {}) as Record<string, unknown>;
  return [identity, root, serverUrl, projectId].every(field => typeof field === 'string') && typeof replaced === 'boolean'
    && (memberId === undefined || typeof memberId === 'string');
};

/** The records, or null when the file is there and cannot be read: it is reported by its path and left as it is. */
function read(mycoHome: string): LeftBehindRecord[] | null {
  const file = leftBehindPath(mycoHome);
  const held = readPrivateJson<{ version?: unknown; left?: unknown }>(file);
  if (!held.ok && held.reason === 'missing') return [];
  if (held.ok && held.value?.version === LEFT_BEHIND_VERSION && Array.isArray(held.value.left) && held.value.left.every(isRecord)) return held.value.left;
  reportSkippedPrivateFile('record of earlier servers', file, { reason: held.ok ? 'malformed' : held.reason });
  return null;
}

/** Replace what was read, and answer whether the file says `left` now. A record that cannot be kept is reported and never stops the connection it is about. Caller holds the registry lock. */
function write(held: LeftBehindRecord[] | null, left: LeftBehindRecord[], mycoHome: string): boolean {
  if (held === null) return false;
  if (JSON.stringify(left) === JSON.stringify(held)) return true;
  try {
    ensureMemberDir(memberRoot(mycoHome), mycoHome);
    writePrivateFileAtomic(leftBehindPath(mycoHome), `${JSON.stringify({ version: LEFT_BEHIND_VERSION, left }, null, 2)}\n`);
    return true;
  } catch (error) {
    reportSkippedPrivateFile('record of earlier servers', leftBehindPath(mycoHome), { reason: 'unwritable', detail: (error as NodeJS.ErrnoException).code });
    return false;
  }
}

const sameConnection = (a: EndedConnection, b: EndedConnection): boolean => a.identity === b.identity && a.serverUrl === b.serverUrl && a.projectId === b.projectId;

/** A repository stopped sending to these; nothing is said until it is connected to another server. Caller holds the registry lock. */
export function noteDisconnected(ended: readonly EndedConnection[], mycoHome: string): void {
  if (ended.length === 0) return;
  const held = read(mycoHome);
  write(held, [...(held ?? []).filter(record => !ended.some(one => sameConnection(one, record))), ...ended.map(one => ({ ...one, replaced: false }))], mycoHome);
}

/** A repository was connected to `serverUrl`, in place of `before`. Answers the connections elsewhere this one replaced. Caller holds the registry lock. */
export function noteConnected(identity: string, serverUrl: string, before: readonly EndedConnection[], mycoHome: string): EndedConnection[] {
  const held = read(mycoHome);
  const own = (held ?? []).filter(record => record.identity === identity);
  const waiting = own.filter(record => !record.replaced).map(({ replaced: _, ...one }): EndedConnection => one);
  const replaced: EndedConnection[] = [];
  for (const one of [...before, ...waiting]) if (one.serverUrl !== serverUrl && !replaced.some(other => sameConnection(one, other))) replaced.push(one);
  const earlier = own.filter(record => record.replaced && record.serverUrl !== serverUrl && !replaced.some(one => sameConnection(one, record)));
  write(held, [...(held ?? []).filter(record => record.identity !== identity), ...earlier, ...replaced.map(one => ({ ...one, replaced: true }))], mycoHome);
  return replaced;
}

/** The connections another server has replaced, or null where the record of them cannot be read. */
export const leftBehind = (mycoHome: string): EndedConnection[] | null => read(mycoHome)?.filter(record => record.replaced).map(({ replaced: _, ...one }) => one) ?? null;

/** Forget the replaced connections `done` names, and answer whether they are forgotten. Caller holds the registry lock. */
export function forgetLeftBehind(done: readonly EndedConnection[], mycoHome: string): boolean {
  const held = read(mycoHome);
  return write(held, (held ?? []).filter(record => !record.replaced || !done.some(one => sameConnection(one, record))), mycoHome);
}
