/**
 * What `myco member export` may say, and what it must never carry.
 *
 * The report is a fixed field set built from the registry, the spool, the
 * refusal log, the latch and the no-membership record. These gates hold the
 * three properties a person pasting one into an issue depends on: no credential
 * and no captured content leave the machine, a code read back from disk is one
 * of the closed set or nothing, and a damaged record never reads as a healthy
 * zero. The unjoined case is a gate of its own — it is the failure the report
 * most often exists to name, so it must still produce a document.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { MemberSpool } from '@myco/member/spool.js';
import { writeRegistryEntry, type RegistryEntry } from '@myco/member/registry.js';
import { recordMissingMembership } from '@myco/member/no-membership.js';
import { memberDiagnostics, projectDiagnostics } from '@myco/member/diagnostics.js';
import { runExport } from '@myco/cli/member.js';
import { tempMycoHome } from './helpers/server.js';

const NOW = 1_800_000_000_000;
const SECRET = 'mt_thisisaverysecrettokenvalue';

let mycoHome: string;
const savedHome = process.env.MYCO_HOME;
beforeEach(() => { mycoHome = tempMycoHome(); process.env.MYCO_HOME = mycoHome; });
const temps: string[] = [];
afterEach(() => {
  if (savedHome === undefined) delete process.env.MYCO_HOME; else process.env.MYCO_HOME = savedHome;
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const entry = (over: Partial<RegistryEntry> = {}): RegistryEntry => ({
  version: 2,
  projectId: 'proj_1',
  serverUrl: 'https://myco.example.com',
  token: SECRET,
  tokenId: 'mt_abc123',
  memberId: 'mem_dev',
  machineId: 'dev-laptop',
  root: '/home/dev/acme-web',
  joinedAt: NOW - 86_400_000,
  updatedAt: NOW - 86_400_000,
  expiresAt: NOW + 86_400_000,
  ...over,
});

/** A refusal log written straight to disk, so a line can be malformed the way a damaged file is. */
function writeRefusedLog(projectId: string, lines: readonly string[]): void {
  const spool = new MemberSpool({ projectId: projectId, serverUrl: 'https://myco.example.com' }, { mycoHome });
  fs.writeFileSync(path.join(spool.dir, 'refused.jsonl'), lines.join('\n') + '\n', { mode: 0o600 });
}

/** An event id as a member mints one; the report carries only ids of this shape. */
const evId = (n: number) => `3f2504e0-4f89-41d3-9a0c-${String(n).padStart(12, '0')}`;

const refusal = (over: Record<string, unknown> = {}) => JSON.stringify({
  eventId: evId(1), sessionId: 'sess_1', kind: 'prompt', code: 'clock_skew', reason: 'the server said /Users/dev/secret.env was ahead', at: NOW, ...over,
});

describe('a member report carries no credential and no captured content', () => {
  it('omits the token, and every field that could hold one', () => {
    const e = entry();
    writeRegistryEntry(e, { mycoHome });
    const report = memberDiagnostics({ mycoHome, now: NOW, entries: [e], missedCapture: [], selection: { root: e.root, scope: 'root' } });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain('"token"');
    // The id that names the credential is what correlates the two halves, and is kept.
    expect(report.projects[0]!.membership.tokenId).toBe('mt_abc123');
    expect(report.projects[0]!.membership.machineId).toBe('dev-laptop');
  });

  it('reports damaged membership fields without serializing their values', () => {
    const e = entry({ tokenId: SECRET, joinedAt: Number.NaN, expiresAt: Number.POSITIVE_INFINITY });
    const membership = projectDiagnostics(e, mycoHome, NOW).membership;
    expect(membership.tokenId).toBeNull();
    expect(membership.joinedAt).toBeNull();
    expect(membership.expiresAt).toBeNull();
    expect(membership.expired).toBeNull();
    expect(membership.unavailableFields).toEqual(['tokenId', 'joinedAt', 'expiresAt']);
    expect(JSON.stringify(membership)).not.toContain(SECRET);
  });

  it('keeps a refusal\'s code and drops the sentence the server sent with it', () => {
    const e = entry();
    writeRegistryEntry(e, { mycoHome });
    writeRefusedLog('proj_1', [refusal()]);
    const facts = projectDiagnostics(e, mycoHome, NOW);
    expect(facts.refusals.entries[0]).toEqual({ eventId: evId(1), sessionId: 'sess_1', kind: 'prompt', code: 'clock_skew', at: NOW, held: false });
    expect(JSON.stringify(facts)).not.toContain('secret.env');
  });
});

describe('a damaged record is not a healthy zero', () => {
  it('counts the lines it could not read, and still reports the ones it could', () => {
    const e = entry();
    writeRegistryEntry(e, { mycoHome });
    writeRefusedLog('proj_1', ['{not json', refusal(), 'also not json']);
    const facts = projectDiagnostics(e, mycoHome, NOW);
    expect(facts.refusals.loggedSinceLastReset).toBe(1);
    expect(facts.refusals.unreadableLines).toBe(2);
  });
});

describe('the report names the roots the caller asked about, and no others', () => {
  it('leaves another project\'s lost capture out of a single-project report', async () => {
    const e = entry();
    writeRegistryEntry(e, { mycoHome });
    recordMissingMembership('/home/dev/unrelated-repo', { mycoHome, now: () => NOW, invokedBy: 'hook stop' });
    const lines: string[] = [];
    await runExport([], { mycoHome, now: () => NOW, cwd: e.root, stdout: (l) => lines.push(l), stderr: () => {} });
    const report = JSON.parse(lines.join('\n')) as { missedCapture: { root: string }[] };
    expect(report.missedCapture).toEqual([]);
  });
});

describe('a spool a report could not read', () => {
  it('reports a session whose own file is unreadable as unknown, not as nothing pending', () => {
    const e = entry();
    writeRegistryEntry(e, { mycoHome });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://myco.example.com' }, { mycoHome });
    fs.mkdirSync(spool.dir, { recursive: true });
    // A directory where the session's records belong: the read fails for a reason that is not absence.
    fs.mkdirSync(path.join(spool.dir, 'sess-a.jsonl'));

    const facts = projectDiagnostics(e, mycoHome, NOW);
    expect(facts.spool.readable).toBe(true);
    expect(facts.spool.sessions).toEqual([{ sessionId: 'sess-a', unacknowledged: null, stateReadable: true, lastDeliveryAt: null }]);
    expect(facts.spool.unacknowledgedTotal).toBeNull();
  });
});

describe('a state file the report can reach but cannot trust', () => {
  it('leaves the pending count unknown rather than counting every record as un-acknowledged', () => {
    const e = entry();
    writeRegistryEntry(e, { mycoHome });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://myco.example.com' }, { mycoHome });
    fs.writeFileSync(path.join(spool.dir, 'sess-a.jsonl'), ['{"a":1}', '{"a":2}'].join('\n') + '\n', 'utf-8');
    // A state whose acknowledged mark is unusable: counting from zero here would
    // report two records pending on a session that may have shipped both.
    fs.writeFileSync(path.join(spool.dir, 'sess-a.state.json'), JSON.stringify({ version: 1, highWater: 'two', prompts: {} }), { mode: 0o600 });

    const facts = projectDiagnostics(e, mycoHome, NOW);
    expect(facts.spool.sessions).toEqual([{ sessionId: 'sess-a', unacknowledged: null, stateReadable: false, lastDeliveryAt: null }]);
    expect(facts.spool.unacknowledgedTotal).toBeNull();
    expect(facts.spool.stateReadable).toBe(false);
  });
});

describe('a Deployment URL carrying credentials', () => {
  it('exports the origin and the path, and neither the userinfo nor the query a token can ride in', () => {
    const e = { ...entry(), serverUrl: 'https://joiner:sQuirrel@deployment.example/base?token=zEbra#fRagment' };
    writeRegistryEntry(e, { mycoHome });

    const facts = projectDiagnostics(e, mycoHome, NOW);
    expect(facts.membership.serverUrl).toBe('https://deployment.example/base');
    expect(JSON.stringify(facts)).not.toMatch(/sQuirrel|joiner|zEbra|fRagment/);
  });
});
