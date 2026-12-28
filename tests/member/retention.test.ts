/**
 * Retention keeps unacknowledged journals and their payloads deliverable at
 * every age. Delivered session state and unreferenced staged bytes may age out.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BUFFER_QUARANTINE_DIRNAME } from '@myco/member/buffer.js';
import { longestDeclaredHookTimeoutMs, unboundedBudget } from '@myco/member/budget.js';
import { MEMBER_SESSION_STATE_RETENTION_MS } from '@myco/member/constants.js';
import { attachmentEvent, mintId, promptEvent, type EnvelopeContext } from '@myco/member/envelope.js';
import { applySpoolRetention, sweepStagedBlobs } from '@myco/member/retention.js';
import { cleanAcknowledgedQuarantine, recoverArchivedQuarantine } from '@myco/member/quarantine.js';
import { drainBacklog } from '@myco/member/backlog.js';
import { MemberSpool } from '@myco/member/capture-observations.js';
import { readSessionState } from '@myco/member/session-state.js';
import { ServerClient } from './helpers/env-client.js';
import { memberRig, tempMycoHome } from './helpers/server.js';

let mycoHome: string;
const savedHome = process.env.MYCO_HOME;
const origErr = process.stderr.write.bind(process.stderr);
const stderrLines: string[] = [];
beforeEach(() => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  stderrLines.length = 0;
  (process.stderr as unknown as { write: (c: unknown) => boolean }).write = ((c: unknown) => { stderrLines.push(String(c)); return true; }) as never;
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
  (process.stderr as unknown as { write: unknown }).write = origErr;
});

const ctxFor = (spool: MemberSpool, sessionId: string): EnvelopeContext => ({ agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: '2.0.0-test' });
const SRC = path.resolve(import.meta.dir, '../../packages/myco/src/member');
const DAY = 86_400_000;
const OLD_HOLD_WINDOW = 30 * DAY;
const OLD_PRUNE_WINDOW = 60 * DAY;

function archiveJournalAndBlobs(spool: MemberSpool, sessionId: string) {
  const archiveDir = path.join(spool.dir, BUFFER_QUARANTINE_DIRNAME);
  const archived = path.join(archiveDir, `${sessionId}.jsonl`);
  const archivedBlobDir = path.join(archiveDir, 'blobs', sessionId);
  fs.mkdirSync(path.dirname(archivedBlobDir), { recursive: true });
  fs.renameSync(path.join(spool.dir, `${sessionId}.jsonl`), archived);
  fs.renameSync(spool.blobsDirFor(sessionId), archivedBlobDir);
  return { archiveDir, archived, archivedBlobDir };
}

async function connectedSpool() {
  const rig = await memberRig();
  const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
  const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch);
  return { rig, spool, client };
}

describe('spool retention', () => {
  it('replays an old quarantined journal and blob, then removes the archive only after acknowledgement', async () => {
    const { rig, spool, client } = await connectedSpool();
    const sessionId = 'sess-archived-replay';
    const ctx = ctxFor(spool, sessionId);
    const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    const source = ctx.stage(bytes, 'image/png');
    const archivedEvent = attachmentEvent(ctx, { blobSource: source, attachmentId: mintId() });
    spool.captureAs({}).append(sessionId, archivedEvent);
    const { archiveDir, archived, archivedBlobDir } = archiveJournalAndBlobs(spool, sessionId);
    const freshEvent = promptEvent(ctx, { promptId: mintId(), text: 'captured after quarantine' });
    spool.captureAs({}).append(sessionId, freshEvent);

    let offline = true;
    const heldClient = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, (input, init) => {
      if (offline) throw new Error('offline');
      return rig.fetch(input, init);
    });
    await drainBacklog(spool, heldClient, unboundedBudget(), { force: true, machineId: 'machine_1', recover: recoverArchivedQuarantine });
    expect(spool.depth(sessionId)).toBe(2);
    expect(spool.readRecords(sessionId).map((record) => record?.eventId)).toEqual([archivedEvent.envelope.eventId, freshEvent.envelope.eventId]);
    expect(fs.existsSync(archived)).toBe(true);
    expect(fs.readFileSync(path.join(spool.blobsDirFor(sessionId), source.sha256))).toEqual(Buffer.from(bytes));
    offline = false;
    const report = await drainBacklog(spool, client, unboundedBudget(), { force: true, machineId: 'machine_1', recover: recoverArchivedQuarantine });
    expect(report.sessions[0].events?.acked).toBe(2);
    expect(rig.rows('events')).toBe(2);
    expect(rig.rows('blobs')).toBe(1);
    expect(fs.existsSync(archived)).toBe(true);
    cleanAcknowledgedQuarantine(spool);
    expect(fs.existsSync(archived)).toBe(false);
    expect(fs.existsSync(archivedBlobDir)).toBe(false);
    expect(fs.existsSync(archiveDir)).toBe(false);
    cleanAcknowledgedQuarantine(spool);
    expect(spool.sessionIds()).toEqual([]);
    expect(rig.rows('events')).toBe(2);
  });

  it('keeps an unacknowledged journal active beyond both age windows', () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    spool.captureAs({}).append('sess-old', promptEvent(ctxFor(spool, 'sess-old'), { promptId: mintId(), text: 'old' }));
    const file = path.join(spool.dir, 'sess-old.jsonl');
    const t0 = Date.now();
    // An active journal remains available as it ages.
    expect(applySpoolRetention(spool, t0 + OLD_HOLD_WINDOW - DAY)).toEqual({ prunedStates: 0, releasedBlobs: 0, prunedTranscripts: 0 });
    expect(fs.existsSync(file)).toBe(true);
    // A spool no walk has reached is only waiting, whatever its age.
    applySpoolRetention(spool, t0 + OLD_HOLD_WINDOW + DAY);
    expect(fs.readFileSync(file, 'utf-8')).toContain('"old"');
    expect(spool.sessionIds()).toEqual(['sess-old']);
    applySpoolRetention(spool, t0 + OLD_HOLD_WINDOW + OLD_PRUNE_WINDOW + DAY);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('keeps staged bytes an undelivered record names at any age, and every byte while a journal line is torn', async () => {
    const { rig, spool, client } = await connectedSpool();
    const old = (Date.now() - longestDeclaredHookTimeoutMs() - DAY) / 1000;
    const stage = (last: number) => {
      const source = spool.stagerFor('sess-staged')(new Uint8Array([137, 80, 78, 71, last]), 'image/png');
      fs.utimesSync(source.path, old, old);
      return source;
    };
    const named = stage(1), unnamed = stage(2);
    spool.captureAs({}).append('sess-staged', attachmentEvent(ctxFor(spool, 'sess-staged'), { blobSource: named, attachmentId: mintId() }));
    const journal = path.join(spool.dir, 'sess-staged.jsonl');
    const whole = fs.readFileSync(journal, 'utf8');
    fs.appendFileSync(journal, '{"_blobSource":');
    expect(sweepStagedBlobs(spool, spool.sessionIds())).toBe(0);
    fs.writeFileSync(journal, whole);
    expect(sweepStagedBlobs(spool, spool.sessionIds())).toBe(1);
    expect([named, unnamed].map((source) => fs.existsSync(source.path))).toEqual([true, false]);
    expect(await spool.drainSession('sess-staged', client, unboundedBudget(), { force: true })).toMatchObject({ acked: 1, remaining: 0 });
    expect(rig.rows('attachments')).toBe(1);
  });

  it('keeps the state of a session whose transcript bytes are undelivered, and lets it go once its transcript file is gone', async () => {
    const { spool, client } = await connectedSpool();
    const t0 = Date.now();
    const file = path.join(fs.mkdtempSync(path.join(mycoHome, 'tx-')), 'sess-tx.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' } })}\n`);
    spool.captureAs({}).appendAndRecord('sess-tx', [promptEvent(ctxFor(spool, 'sess-tx'), { promptId: mintId(), text: 'tx' })], (state) => {
      state.transcript = { path: file, transcriptId: 'tx-kept', inode: Number(fs.statSync(file).ino), nextOffset: 0, parsedSize: 0 };
    }, t0);
    await spool.drainSession('sess-tx', client, unboundedBudget(), { now: () => t0, force: true });
    expect(spool.sessionIds()).toEqual([]);
    expect(spool.transcriptBacklogIds()).toEqual(['sess-tx']);
    const late = t0 + MEMBER_SESSION_STATE_RETENTION_MS + DAY;
    expect(applySpoolRetention(spool, late, { delivered: true }).prunedStates).toBe(0);
    expect(readSessionState(spool.dir, 'sess-tx').transcript?.path).toBe(file);
    // Its place is kept by the file being ahead of it, also where the mark that says so was lost.
    spool.clearTranscriptBacklog('sess-tx');
    expect(applySpoolRetention(spool, late, { delivered: true }).prunedStates).toBe(0);
    spool.markTranscriptBacklog('sess-tx');

    fs.rmSync(file);
    const report = await drainBacklog(spool, client, unboundedBudget(), { force: true, machineId: 'machine_1' });
    expect(report).toEqual({ endedBy: 'done', sessions: [{ sessionId: 'sess-tx' }] });
    expect(spool.transcriptBacklogIds()).toEqual([]);
    expect(applySpoolRetention(spool, late, { delivered: true }).prunedStates).toBe(1);
  });

  it('never reclaims bytes another session staged and has not committed yet: the attachment still uploads', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    // Session A's Stop is mid-parse: the bytes are staged, the record and its
    // `attachmentKeys` receipt have not been committed.
    const source = spool.stagerFor('sess-A')(new Uint8Array([137, 80, 78, 71, 1, 2, 3]), 'image/png');

    // Session B's probing hook runs retention over the whole project.
    const swept = applySpoolRetention(spool);
    expect(swept.releasedBlobs).toBe(0);
    expect(fs.existsSync(source.path)).toBe(true);

    // A commits, and the record it committed can still be delivered.
    spool.captureAs({}).append('sess-A', attachmentEvent(ctxFor(spool, 'sess-A'), { blobSource: source, attachmentId: mintId() }));
    const result = await spool.drainSession('sess-A', new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch), unboundedBudget(), { force: true });
    expect({ acked: result.acked, refused: result.refused }).toEqual({ acked: 1, refused: 0 });
    expect(rig.rows('attachments')).toBe(1);
    expect(spool.readRefused().entries).toEqual([]);
  });

  it('does not delete a byte refreshed by a concurrent session stager', async () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const sessionId = 'sess-racing-stage';
    const source = spool.stagerFor(sessionId)(new Uint8Array([9, 8, 7, 6]), 'application/octet-stream');
    spool.captureAs({}).append(sessionId, promptEvent(ctxFor(spool, sessionId), { promptId: mintId(), text: 'live' }));
    const old = (Date.now() - longestDeclaredHookTimeoutMs() - DAY) / 1000;
    fs.utimesSync(source.path, old, old);
    const marker = path.join(mycoHome, 'stager-finished');
    const spoolModule = path.resolve(SRC, 'spool.ts');
    const script = `import fs from 'node:fs'; import { MemberSpool } from ${JSON.stringify(spoolModule)}; new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome: ${JSON.stringify(mycoHome)} }).stagerFor(${JSON.stringify(sessionId)})(new Uint8Array([9, 8, 7, 6]), 'application/octet-stream'); fs.writeFileSync(${JSON.stringify(marker)}, 'done');`;
    const realStat = fs.statSync.bind(fs);
    let child: ReturnType<typeof spawn> | undefined;
    let finished: Promise<number | null> | undefined;
    const paused = spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
      const stat = realStat(file, ...args as []);
      if (String(file) !== source.path || child !== undefined) return stat;
      child = spawn(process.execPath, ['-e', script], { env: process.env, stdio: 'ignore' });
      finished = new Promise<number | null>((resolve, reject) => { child!.on('error', reject); child!.on('exit', resolve); });
      const deadline = Date.now() + 400;
      while (!fs.existsSync(marker) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      return stat;
    }) as typeof fs.statSync);
    try {
      sweepStagedBlobs(spool, spool.sessionIds());
      expect(child).toBeDefined();
      expect(await finished).toBe(0);
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.existsSync(source.path)).toBe(true);
    } finally {
      paused.mockRestore();
      if (child?.exitCode === null) child.kill('SIGTERM');
    }
  });
});
