/**
 * `myco member drain [--all]` runs the one drain implementation unbounded and
 * ignoring the latch; `myco member status` prints the entry with the token
 * redacted, expiry, spool depth, last ack/refusal, and the latch.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mintId, promptEvent, type EnvelopeContext } from '@myco/member/envelope.js';
import { MemberSpool } from '@myco/member/spool.js';
import { MEMBER_INLINE_TEXT_MAX_BYTES } from '@myco/member/constants.js';
import { readSessionState } from '@myco/member/session-state.js';
import { run as runMemberCli } from '@myco/cli/member.js';
import { memberRig, tempMycoHome, type MemberRig } from './helpers/server.js';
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
});
