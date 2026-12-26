/**
 * The journals an earlier build set aside in `quarantine/`: replayed through the live spool, and removed once their
 * replay is accounted for. No build writes there any more, so this is a detached helper's work and an explicit drain's,
 * and no hook loads it.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { LifecycleLock } from '../utils/lifecycle-lock.js';
import { CaptureLossLedger } from './capture-loss.js';
import type { OutboundEvent } from './envelope.js';
import { deploymentKeyFor } from './registry.js';
import { anyRetirement } from './routing.js';
import { readSessionState } from './session-state.js';
import { BUFFER_QUARANTINE_DIRNAME, WIRE_FIELDS, type MemberSpool, type SpoolRecord } from './spool.js';
import { readStagedBlob } from './staged-blobs.js';
import { assertMemberPathContained, ensurePrivateFile, memberRoot, pathIsAbsent, readPrivateJson, writePrivateFileAtomic } from './store.js';

interface ArchiveReplay {
  sessionId: string;
  replayedAt: number;
  eventIds: string[];
  lostRecords: number;
  counted?: boolean;
}

const ARCHIVE_REPLAY_SUFFIX = '.replayed.json';
const ARCHIVE_LEASE_FILE = '.quarantine-recovery.lock';
const archiveWarning = (file: string, why: string): void => {
  process.stderr.write(`[myco] member: archived journal ${file} could not be recovered: ${why}\n`);
};

function withArchiveLease(spool: MemberSpool, action: () => number): number {
  const file = path.join(spool.dir, ARCHIVE_LEASE_FILE);
  try {
    ensurePrivateFile(file);
    const lease = LifecycleLock.acquire(file, { command: 'myco member quarantine recovery' });
    if (!lease.acquired) return 0;
    try { return action(); }
    finally { lease.lock.release(); }
  } catch (error) {
    archiveWarning(file, error instanceof Error ? error.message : String(error));
    return 0;
  }
}

function archiveReplayOf(file: string): ArchiveReplay | null {
  const read = readPrivateJson<ArchiveReplay>(file);
  if (!read.ok) return null;
  const value = read.value;
  return value !== null && typeof value === 'object' && typeof value.sessionId === 'string'
    && typeof value.replayedAt === 'number' && Number.isFinite(value.replayedAt)
    && Array.isArray(value.eventIds) && value.eventIds.every((id) => typeof id === 'string')
    && Number.isSafeInteger(value.lostRecords) && value.lostRecords >= 0
    && (value.counted === undefined || typeof value.counted === 'boolean') ? value : null;
}

function archiveRecord(line: unknown): line is SpoolRecord {
  if (line === null || typeof line !== 'object') return false;
  const record = line as Partial<SpoolRecord>;
  return typeof record.sessionId === 'string' && record.sessionId !== ''
    && typeof record.eventId === 'string' && record.eventId !== '' && typeof record.kind === 'string'
    && record.payload !== null && typeof record.payload === 'object' && !Array.isArray(record.payload)
    && (record._blobSource === undefined || (typeof record._blobSource.path === 'string'
      && typeof record._blobSource.sha256 === 'string' && /^[a-f0-9]{64}$/.test(record._blobSource.sha256)
      && typeof record._blobSource.mediaType === 'string' && typeof record._blobSource.size === 'number'
      && Number.isSafeInteger(record._blobSource.size) && record._blobSource.size >= 0));
}

function quarantineNames(spool: MemberSpool, suffix: string): string[] {
  const dir = path.join(spool.dir, BUFFER_QUARANTINE_DIRNAME);
  try {
    assertMemberPathContained(dir, spool.mycoHome);
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
      .map((entry) => entry.name);
  } catch (error) {
    if (!pathIsAbsent(dir)) archiveWarning(dir, error instanceof Error ? error.message : String(error));
    return [];
  }
}

function liveArchiveRecords(spool: MemberSpool, sessionId: string): Array<SpoolRecord | null> | null {
  try {
    return spool.withSessionRecordsLock(sessionId, (read) => read.readable ? read.records : read.absent === true ? [] : null);
  } catch { return null; }
}

function readArchivedRecords(spool: MemberSpool, file: string): { records: SpoolRecord[]; damaged: string[] } {
  assertMemberPathContained(file, spool.mycoHome);
  const records: SpoolRecord[] = [];
  const damaged: string[] = [];
  const prefix = `${spool.projectId}:${path.basename(file)}`;
  for (const [index, line] of fs.readFileSync(file, 'utf8').split('\n').entries()) {
    if (line.trim() === '') continue;
    try {
      const record = JSON.parse(line) as unknown;
      if (archiveRecord(record)) records.push(record);
      else damaged.push(`${prefix}:${index}:${crypto.createHash('sha256').update(line).digest('hex')}`);
    } catch { damaged.push(`${prefix}:${index}:${crypto.createHash('sha256').update(line).digest('hex')}`); }
  }
  if (records.length === 0 && damaged.length === 0) damaged.push(`${prefix}:empty`);
  return { records, damaged };
}

function classifyArchivedRecords(spool: MemberSpool, file: string, base: string): { sessionId: string; records: SpoolRecord[]; damaged: string[] } {
  const read = readArchivedRecords(spool, file);
  const records: SpoolRecord[] = [];
  const damaged = [...read.damaged];
  const sessionId = read.records[0]?.sessionId ?? base;
  for (const record of read.records) {
    if (record.sessionId !== sessionId) { damaged.push(`${spool.projectId}:${base}:foreign-session:${record.eventId}`); continue; }
    const source = record._blobSource;
    if (source !== undefined) {
      try {
        const original = path.join(spool.blobsDirFor(sessionId), source.sha256);
        const legacy = path.join(spool.blobsDir, source.sha256);
        const pending = path.relative(path.join(memberRoot(spool.mycoHome), 'pending'), path.resolve(source.path)).split(path.sep);
        const pendingTail = pending.slice(-3);
        const pendingSource = pendingTail[0] === 'blobs' && pendingTail[1] === sessionId && pendingTail[2] === source.sha256
          && (pending.length === 4 && /^[a-f0-9]{16,64}$/.test(pending[0])
            || pending.length === 5 && spool.routing !== null && pending[0] === deploymentKeyFor(spool.routing.serverUrl)
              && /^[a-f0-9]{16,64}$/.test(pending[1]));
        if (path.resolve(source.path) !== path.resolve(original) && path.resolve(source.path) !== path.resolve(legacy)
            && !pendingSource) throw new Error('unexpected staged path');
        assertMemberPathContained(source.path, spool.mycoHome);
        assertMemberPathContained(path.join(spool.dir, BUFFER_QUARANTINE_DIRNAME, 'blobs', base, source.sha256), spool.mycoHome);
      } catch { damaged.push(`${spool.projectId}:${base}:invalid-source:${record.eventId}`); continue; }
    }
    records.push(record);
  }
  return { sessionId, records, damaged };
}

function archiveMatches(marker: ArchiveReplay | null, archive: ReturnType<typeof classifyArchivedRecords>): marker is ArchiveReplay {
  return marker !== null && marker.sessionId === archive.sessionId && marker.lostRecords === archive.damaged.length
    && marker.eventIds.length === archive.records.length && archive.records.every((record, index) => record.eventId === marker.eventIds[index]);
}

function recordArchiveLoss(spool: MemberSpool, file: string, damaged: string[], at: number): boolean {
  const recorded = new CaptureLossLedger(spool.dir).record(damaged.map(key => ({ key, kind: 'record', at })));
  if (damaged.length > 0 && recorded) archiveWarning(file, `${damaged.length} damaged record(s) counted as capture loss`);
  return recorded;
}

/** Replay quarantine journals through ordinary delivery while retaining each archive until its replay is acknowledged. */
export function recoverArchivedQuarantine(spool: MemberSpool, now: number = Date.now(), canRecover: () => boolean = () => true): number {
  if (!canRecover()) return 0;
  if (quarantineNames(spool, '.jsonl').length === 0) return 0;
  return withArchiveLease(spool, () => recoverArchivedQuarantineUnlocked(spool, now, canRecover));
}

function recoverArchivedQuarantineUnlocked(spool: MemberSpool, now: number, canRecover: () => boolean): number {
  const dir = path.join(spool.dir, BUFFER_QUARANTINE_DIRNAME);
  let recovered = 0;
  for (const name of quarantineNames(spool, '.jsonl')) {
    if (!canRecover()) break;
    const base = name.slice(0, -'.jsonl'.length);
    const file = path.join(dir, name);
    const markerFile = path.join(dir, `${base}${ARCHIVE_REPLAY_SUFFIX}`);
    try {
      const archive = classifyArchivedRecords(spool, file, base);
      const { sessionId, records, damaged } = archive;
      const marker = archiveReplayOf(markerFile);
      const eventIds = records.map((record) => record.eventId);
      if (archiveMatches(marker, archive)) {
        if (marker.counted === false && recordArchiveLoss(spool, file, damaged, marker.replayedAt)) {
          marker.counted = true;
          writePrivateFileAtomic(markerFile, JSON.stringify(marker));
        }
        const live = liveArchiveRecords(spool, sessionId);
        if (live !== null) {
          const liveIds = new Set(live.map(record => record?.eventId));
          if (eventIds.every(id => liveIds.has(id))) continue;
          const state = readSessionState(spool.dir, sessionId);
          if ((state.lastAccountedAt ?? state.lastAckAt ?? 0) >= marker.replayedAt
              && eventIds.every(id => !liveIds.has(id))) continue;
        }
      }
      const events: OutboundEvent[] = records.map((record) => {
        const envelope = Object.fromEntries(WIRE_FIELDS.map((field) => [field, record[field]])) as unknown as OutboundEvent['envelope'];
        const original = record._blobSource;
        if (original === undefined) return { envelope };
        const candidate = { ...original, path: path.join(dir, 'blobs', base, original.sha256) };
        const archiveBytes = readStagedBlob(candidate);
        if (archiveBytes.status === 'ready') return { envelope, blobSource: spool.stagerFor(sessionId)(archiveBytes.bytes, original.mediaType) };
        const originalBytes = readStagedBlob(original);
        if (originalBytes.status === 'ready') return { envelope, blobSource: spool.stagerFor(sessionId)(originalBytes.bytes, original.mediaType) };
        return { envelope, blobSource: archiveBytes.status === 'missing' ? original : candidate };
      });
      if (events.length > 0 && !spool.prependRecovered(sessionId, events, {}, now)) continue;
      const counted = recordArchiveLoss(spool, file, damaged, now);
      writePrivateFileAtomic(markerFile, JSON.stringify({ sessionId, replayedAt: now, eventIds, lostRecords: damaged.length, counted } satisfies ArchiveReplay));
      recovered += 1;
    } catch (error) {
      archiveWarning(file, error instanceof Error ? error.message : String(error));
    }
  }
  return recovered;
}

/** Delete only archives whose replayed records have all passed the live journal's acknowledgement mark. */
export function cleanAcknowledgedQuarantine(spool: MemberSpool): number {
  if (spool.routing && anyRetirement(spool.routing, spool.mycoHome)) return 0;
  if (quarantineNames(spool, ARCHIVE_REPLAY_SUFFIX).length === 0) return 0;
  return withArchiveLease(spool, () => cleanAcknowledgedQuarantineUnlocked(spool));
}

function cleanAcknowledgedQuarantineUnlocked(spool: MemberSpool): number {
  const dir = path.join(spool.dir, BUFFER_QUARANTINE_DIRNAME);
  let cleaned = 0;
  for (const name of quarantineNames(spool, ARCHIVE_REPLAY_SUFFIX)) {
    const base = name.slice(0, -ARCHIVE_REPLAY_SUFFIX.length);
    const file = path.join(dir, `${base}.jsonl`);
    const markerFile = path.join(dir, name);
    const marker = archiveReplayOf(markerFile);
    if (marker === null || marker.counted === false) continue;
    try {
      assertMemberPathContained(file, spool.mycoHome);
      const blobDir = path.join(dir, 'blobs', base);
      assertMemberPathContained(blobDir, spool.mycoHome);
      if (!pathIsAbsent(file)) {
        const archived = classifyArchivedRecords(spool, file, base);
        if (!archiveMatches(marker, archived)) continue;
      }
      if (marker.eventIds.length > 0) {
        const live = liveArchiveRecords(spool, marker.sessionId);
        if (live === null) continue;
        const state = readSessionState(spool.dir, marker.sessionId);
        if ((state.lastAccountedAt ?? state.lastAckAt ?? 0) < marker.replayedAt) continue;
        if (live.some((record, index) => index >= state.highWater && marker.eventIds.includes(record?.eventId ?? ''))) continue;
      }
      if (!pathIsAbsent(file)) fs.unlinkSync(file);
      fs.rmSync(blobDir, { recursive: true, force: true });
      fs.unlinkSync(markerFile);
      cleaned += 1;
    } catch (error) {
      archiveWarning(file, error instanceof Error ? error.message : String(error));
    }
  }
  try { fs.rmdirSync(path.join(dir, 'blobs')); } catch { /* archives or other files remain */ }
  try { fs.rmdirSync(dir); } catch { /* archives or other files remain */ }
  return cleaned;
}
