/**
 * `myco member drain [--all]` runs the one drain implementation unbounded and
 * ignoring the latch; `myco member status` prints the entry with the token
 * redacted, expiry, spool depth, last ack/refusal, and the latch.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { mintId, promptEvent, type EnvelopeContext } from '@myco/member/envelope.js';
import { MemberSpool } from '@myco/member/spool.js';
import { MEMBER_INLINE_TEXT_MAX_BYTES } from '@myco/member/constants.js';
import { readSessionState, updateSessionState } from '@myco/member/session-state.js';
import { transcriptPointerFor } from '@myco/member/transcript.js';
import { listRegistryEntries } from '@myco/member/registry.js';
import { projectDiagnostics } from '@myco/member/diagnostics.js';
import { run as runMemberCli } from '@myco/cli/member.js';
import { MEMBER_HELP } from '@myco/cli/member.js';
import { memberRig, TEST_MACHINE_ID, tempMycoHome, type MemberRig } from './helpers/server.js';
import { registerTestMember } from './helpers/hooks.js';

let mycoHome: string;
let rig: MemberRig;
const savedHome = process.env.MYCO_HOME;
const origErr = process.stderr.write.bind(process.stderr);
beforeEach(async () => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  (process.stderr as unknown as { write: (c: unknown) => boolean }).write = (() => true) as never;
  rig = await memberRig();
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
  (process.stderr as unknown as { write: unknown }).write = origErr;
});

const ctxFor = (spool: MemberSpool, sessionId: string): EnvelopeContext => ({ agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: '2.0.0-test' });

describe('myco member drain / status', () => {
  it('drain delivers every spooled event for the current project, ignoring the latch; status reports the redacted entry and an empty spool afterwards', async () => {
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    for (let i = 0; i < 4; i++) spool.captureAs({}).append('sess-cli', promptEvent(ctxFor(spool, 'sess-cli'), { promptId: mintId(), text: `p${i}` }));
    spool.markOffline(Date.now(), {});
    const out: string[] = [];
    const err: string[] = [];
    await runMemberCli(['status'], { mycoHome, fetch: rig.fetch, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
    const status = out.join('\n');
    expect(status).toContain('project:    proj_1');
    expect(status).not.toContain(rig.token);
    expect(status).toContain(`token:      ${rig.token.slice(0, 4)}…${rig.token.slice(-4)} (${rig.tokenId})`);
    expect(status).toContain('sess-cli — 4 un-acknowledged');
    expect(status).toContain('latch:      offline since');
    expect(status).toContain('refused:    0 logged');

    out.length = 0;
    await runMemberCli(['drain'], { mycoHome, fetch: rig.fetch, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
    expect(out.join('\n')).toContain('proj_1 sess-cli: sent 4, acked 4, refused 0, remaining 0');
    expect(rig.rows('events')).toBe(4);
    expect(spool.readLatch()).toBeNull();

    out.length = 0;
    await runMemberCli(['status'], { mycoHome, fetch: rig.fetch, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
    expect(out.join('\n')).toContain('spool:      0 session file(s), 0 un-acknowledged event(s)');
    expect(out.join('\n')).toContain('latch:      online');
    expect(err).toEqual([]);
  });

  it('status reports the acknowledgement of a session whose spool file the drain has already deleted, and reports none when nothing has ever been acked', async () => {
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    const out: string[] = [];
    const err: string[] = [];
    const status = async (): Promise<string> => {
      out.length = 0;
      await runMemberCli(['status'], { mycoHome, fetch: rig.fetch, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
      return out.join('\n');
    };

    spool.captureAs({}).append('sess-acked', promptEvent(ctxFor(spool, 'sess-acked'), { promptId: mintId(), text: 'delivered' }));
    expect(await status()).toContain('last delivery: none acknowledged yet');

    await runMemberCli(['drain'], { mycoHome, fetch: rig.fetch, stdout: () => {}, stderr: (l) => err.push(l) });
    expect(spool.sessionIds()).toEqual([]);
    expect(spool.stateSessionIds()).toContain('sess-acked');

    const delivered = await status();
    expect(delivered).toContain('spool:      0 session file(s), 0 un-acknowledged event(s)');
    expect(delivered).toMatch(/last delivery: acknowledged /);
    expect(err).toEqual([]);
  });

  it('status counts a transcript segment the Deployment acknowledged as a delivery, for a session that shipped nothing else', async () => {
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    // A session whose turns arrive only in its transcript (`turnRowSource: transcript`): no event of its own is spooled.
    const dir = fs.mkdtempSync(path.join(mycoHome, 'tx-'));
    const tx = path.join(dir, 'sess-segments.jsonl');
    fs.writeFileSync(tx, JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }) + '\n');
    updateSessionState(spool.dir, 'sess-segments', (s) => { s.transcript = transcriptPointerFor(tx, TEST_MACHINE_ID)!; s.agent = 'claude-code'; });
    spool.markTranscriptBacklog('sess-segments');
    const before = Date.now();
    await runMemberCli(['drain'], { mycoHome, fetch: rig.fetch, stdout: () => {}, stderr: () => {} });
    expect(rig.rows('transcript_segments')).toBe(1);
    expect(readSessionState(spool.dir, 'sess-segments').lastAckAt).toBeUndefined();

    const out: string[] = [];
    await runMemberCli(['status'], { mycoHome, fetch: rig.fetch, stdout: (l) => out.push(l), stderr: () => {} });
    expect(out.join('\n')).toMatch(/last delivery: acknowledged /);
    const facts = projectDiagnostics(listRegistryEntries(mycoHome)[0], mycoHome, Date.now());
    expect(facts.spool.lastDeliveryAt).toBeGreaterThanOrEqual(before);
  });

  it('does not count a blob the Deployment took as a delivery when the record it belongs to is refused', async () => {
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    // A record too long to travel inline, of a kind the Deployment does not take: its bytes upload, the record is refused.
    const event = promptEvent(ctxFor(spool, 'sess-blob'), { promptId: mintId(), text: 'x'.repeat(MEMBER_INLINE_TEXT_MAX_BYTES + 10) });
    (event.envelope as { kind: string }).kind = 'future.kind';
    spool.captureAs({}).append('sess-blob', event);
    await runMemberCli(['drain'], { mycoHome, fetch: rig.fetch, stdout: () => {}, stderr: () => {} });
    expect(rig.rows('blobs')).toBe(1);
    expect(rig.rows('events')).toBe(0);
    expect(readSessionState(spool.dir, 'sess-blob').lastDeliveryAt).toBeUndefined();
    const out: string[] = [];
    await runMemberCli(['status'], { mycoHome, fetch: rig.fetch, stdout: (l) => out.push(l), stderr: () => {} });
    expect(out.join('\n')).toContain('last delivery: none acknowledged yet');
  });

  it('--all walks every registry entry; without an entry for the cwd the op says so and does nothing', async () => {
    const out: string[] = [];
    const err: string[] = [];
    await runMemberCli(['drain'], { mycoHome, fetch: rig.fetch, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
    expect(err.join('\n')).toContain('no registry entry');
    expect(out).toEqual([]);
    const other = await rig.otherMachine();
    registerTestMember({ mycoHome, token: other.token, tokenId: other.tokenId, projectId: 'proj_1', root: path.join(mycoHome, 'elsewhere') });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    spool.captureAs({}).append('sess-all', promptEvent(ctxFor(spool, 'sess-all'), { promptId: mintId(), text: 'x' }));
    await runMemberCli(['drain', '--all'], { mycoHome, fetch: rig.fetch, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
    expect(out.join('\n')).toContain('proj_1 sess-all: sent 1, acked 1');
    expect(rig.rows('events')).toBe(1);
  });

  it('an unknown op prints the help and sets a non-zero exit code', async () => {
    const err: string[] = [];
    await runMemberCli(['frobnicate'], { mycoHome, stderr: (l) => err.push(l) });
    expect(err.join('\n')).toContain(MEMBER_HELP.trim().split('\n')[0]);
    expect(process.exitCode).toBe(2);
    process.exitCode = 0;
  });
});
