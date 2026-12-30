import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { globalFetchDouble } from '../helpers/global-fetch.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run as setup } from '@myco/cli/setup.js';
import { homeReport, refusedHookChecks, useHomeDoctor, type MemberDoctorDeps } from '@myco/cli/member-doctor.js';
import { runMemberVerb } from '@myco/cli/member-dispatch.js';
import { helpText, MEMBER_USAGE } from '@myco/cli/help.js';
import { runDrain, runProvision } from '@myco/cli/member.js';
import { MemberSpool } from '@myco/member/spool.js';
import { CaptureLossLedger } from '@myco/member/capture-loss.js';
import { promptEvent, mintId } from '@myco/member/envelope.js';
import { NO_AGENT_HERE } from '@myco/cli/doctor-output.js';
import { newRunnerBearer, publishRunnerRecord, RUNNER_RECORD_VERSION, withRunnerLock } from '@myco/runner/runner-registry.js';
import { rootKeyFor } from '@myco/member/auto-join.js';
import { appendPending, recordJoinEvidence } from '@myco/member/pending.js';
import { updateSessionState } from '@myco/member/session-state.js';
import { formatCheck } from '@myco/cli/doctor-member.js';
import { recordDefaultDeployment } from '@myco/member/default-deployment.js';
import { recordProvision } from '@myco/symbionts/member-provision-record.js';
import { getPluginVersion } from '@myco/version.js';
import { readRegistryEntry, writeDeploymentMembership, writeRegistryEntry } from '@myco/member/registry.js';
import { recordRefusedHook, REFUSED_HOOK_RETENTION_MS } from '@myco/member/refused-hooks.js';
import { recordingPlatform } from '../member/helpers/service-platform.js';

let scratch: string;
let home: string;
let deps: MemberDoctorDeps;
let platform: ReturnType<typeof recordingPlatform>;
let savedHome: string | undefined;
const now = Date.parse('2026-11-16T12:00:00Z');
const personal = 'https://homelab.example';
const work = 'https://work.example';
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-doctor-home-'));
  home = path.join(scratch, 'myco');
  fs.mkdirSync(home, { recursive: true });
  savedHome = process.env.HOME;
  process.env.HOME = path.join(scratch, 'home');
  fs.mkdirSync(process.env.HOME, { recursive: true });
  platform = recordingPlatform();
  deps = {
    cwd: scratch, mycoHome: home, now: () => now, fetch: async () => new Response('{}', { status: 200 }),
    worker: { home: process.env.HOME, mycoHome: home, platform: 'linux', runner: platform.runner, lockDir: path.join(scratch, 'locks'), ownDeploymentUrls: async () => [] },
  };
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(scratch, { recursive: true, force: true });
});
function join(serverUrl: string, root?: string, projectId = serverUrl === work ? 'proj_work' : 'proj_home') {
  const membership = { serverUrl, token: 'A'.repeat(43), machineId: 'machine-one', joinedAt: 1, updatedAt: 1, expiresAt: now + 7 * 86400_000 };
  if (root) {
    fs.mkdirSync(root, { recursive: true });
    writeRegistryEntry({ ...membership, version: 2, root, projectId }, { mycoHome: home });
  } else writeDeploymentMembership(membership, { mycoHome: home });
}
const unexpectedBlob = (): never => { throw new Error('Expected an inline prompt'); };
const report = async () => (await homeReport(home, deps)).map(check => check.detail).join('\n');

describe('home doctor', () => {
  const output = async (args: string[] = []) => {
    const lines: string[] = [];
    const ok = await runMemberVerb('doctor', args, { ...deps, renew: false, stdout: line => lines.push(line) });
    if (lines[0]?.startsWith('myco doctor')) {
      const heading = lines[0].match(/\((\d+) failed, (\d+) warnings?\)/);
      const counts = { FAIL: 0, WARN: 0 };
      for (const line of lines) {
        const match = args.includes('--all') ? line.match(/^  \S.*?: (FAIL|WARN) /) : line.match(/^  (FAIL|WARN) /);
        if (match) counts[match[1] as 'FAIL' | 'WARN'] += 1;
      }
      expect([counts.FAIL, counts.WARN]).toEqual(heading ? [Number(heading[1]), Number(heading[2])] : [0, 0]);
    }
    return { ok, text: lines.join('\n'), lines };
  };
  const setupOutput = async () => {
    const lines: string[] = [];
    const code = await setup(['--status'], { ...deps, fetch: deps.fetch && globalFetchDouble(deps.fetch), agents: () => ['claude-code'], stdout: line => lines.push(line) });
    return { code, text: lines.join('\n') };
  };
  const connectedHome = () => {
    const roots = Array.from({ length: 15 }, (_, index) => path.join(scratch, `repository-${index + 1}`));
    for (const [index, root] of roots.entries()) join(personal, root, `proj_repo_${index + 1}`);
    const binary = path.join(home, 'bin', 'myco');
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    runProvision(['--server', personal], { mycoHome: home, cwd: scratch, agents: () => ['claude-code', 'codex', 'cursor', 'opencode', 'antigravity', 'windsurf'], stdout: () => {} });
    return roots;
  };

  const connectedCapture = () => {
    const roots = connectedHome();
    return { roots, root: roots[0], spool: new MemberSpool(readRegistryEntry(roots[0], home)!, { mycoHome: home }) };
  };
  const transcript = (spool: MemberSpool, sessionId: string, at: number) => {
    const file = path.join(scratch, `${sessionId}.jsonl`);
    fs.writeFileSync(file, 'test');
    fs.utimesSync(file, new Date(at), new Date(at));
    updateSessionState(spool.dir, sessionId, state => {
      state.transcript = { path: file, transcriptId: sessionId, inode: 1, nextOffset: 0, parsedSize: 4 };
      state.hookAt = at;
      state.lastDeliveryAt = now - 4 * 60_000;
    }, at);
    return file;
  };

  it('counts sessions with events and transcripts once, including transcript-only sessions', async () => {
    const { roots: [root, alias], spool } = connectedCapture();
    writeRegistryEntry({ ...readRegistryEntry(root, home)!, root: alias }, { mycoHome: home });
    for (const sessionId of ['both', 'transcript-only']) transcript(spool, sessionId, now - 120_000);
    spool.captureAs({}).append('both', promptEvent({ stage: unexpectedBlob, agent: 'claude-code', sessionId: 'both', now: () => now - 180_000 }, { promptId: mintId(), text: 'waiting event' }));
    const result = await output();
    expect(result.ok).toBe(true);
    expect((await output(['--all'])).text).toContain('2 sessions waiting (1 with events, 2 with transcripts); oldest activity 3 minutes ago');
    expect(result.text).toContain('myco member drain');
    expect((await output(['--all'])).text).toContain('proj_repo_1 (2 connected repositories:');
  });

  it('says once why many folders hold capture, soonest to be discarded first, and names each folder with --all', async () => {
    join(personal);
    const day = 86400_000;
    const roots = [3, 1, 2, 4, 5].map((age) => {
      const root = path.join(scratch, `short-lived-${age}`);
      fs.mkdirSync(root, { recursive: true });
      const event = promptEvent({ stage: unexpectedBlob, agent: 'claude-code', sessionId: `s${age}`, now: () => now - age * day }, { promptId: mintId(), text: 'held' });
      appendPending({ root, rootKey: rootKeyFor(root, home), serverUrl: personal }, `s${age}`, [event], undefined, { login: {}, mycoHome: home, now: now - age * day });
      recordJoinEvidence([rootKeyFor(root, home)], personal, 'answered', null, { mycoHome: home, now: now - age * day });
      return { age, root };
    }).sort((a, b) => b.age - a.age).map(({ root }) => root);
    const naming = (lines: string[]) => lines.filter(line => roots.some(root => line.includes(root)));
    const short = naming((await output()).lines);
    expect(short).toHaveLength(1);
    expect(short[0]).toContain('5 sessions');
    expect(short[0]).toContain('5 folders');
    expect(roots.filter(root => short[0]!.includes(root))).toEqual(roots.slice(0, 3));
    expect(naming((await output(['--all'])).lines).map(line => roots.findIndex(root => line.includes(root)))).toEqual([0, 1, 2, 3, 4]);
  });

  it('says in the default report that no agent is ready for this machine\'s runner, until one is', async () => {
    join(personal);
    const record = (offered: string[]) => withRunnerLock(personal, lock => publishRunnerRecord(lock, { version: RUNNER_RECORD_VERSION, serverUrl: personal, deploymentId: 'dep_one', runnerId: 'runner_one',
      name: 'one', token: newRunnerBearer(), lastOffer: { offered, withheld: [], observedAt: now } }), home);
    const told = async () => (await output()).lines.filter(line => line.includes(NO_AGENT_HERE)).length;
    await record([]);
    expect(await told()).toBe(1);
    await record(['claude-code']);
    expect(await told()).toBe(0);
  });

  it('names an unreadable capture loss file in the default report', async () => {
    const { spool } = connectedCapture();
    const file = path.join(spool.dir, 'capture-losses.json');
    fs.writeFileSync(file, '{broken', { mode: 0o600 });
    const result = await output();
    const problem = result.lines.find(line => line.startsWith('  WARN Capture losses:'))!;
    expect(problem).toContain(file);
    expect(problem).toContain('malformed');
  });

  it('reports recent loss kinds and dates without counting old losses as recent', async () => {
    const { root, spool } = connectedCapture();
    fs.unlinkSync(transcript(spool, 'missing-transcript', now));
    spool.markTranscriptBacklog('missing-transcript');
    const unchecked = await output();
    expect(unchecked.text).toContain('some capture could not be checked');
    expect(unchecked.text).not.toContain('unavailable transcript');
    await runDrain([], { ...deps, cwd: root, stdout: () => {} });
    await runDrain([], { ...deps, cwd: root, stdout: () => {} });
    new CaptureLossLedger(spool.dir, () => now).record([{ kind: 'payload', key: 'future-clock', at: now + 400 * 86400_000 }]);
    new CaptureLossLedger(spool.dir, () => now).record([
      { kind: 'payload', key: 'recent', at: now }, { kind: 'plan', key: 'old', at: now - 10 * 86400_000 },
      { kind: 'record', key: 'damage', at: now },
    ]);
    new CaptureLossLedger(spool.dir, () => now, 'mem_another').record([{ kind: 'payload', key: 'of-another', at: now }]);
    updateSessionState(spool.dir, 'of-another', (state) => { state.memberId = 'mem_another'; });
    spool.appendRefused({ eventId: 'of-another', sessionId: 'of-another', kind: 'prompt', code: 'parse', reason: 'bad', at: now });
    const result = await output();
    expect(result.ok).toBe(true);
    expect(result.text).not.toContain('some capture could not be checked');
    expect(result.text).toContain('1 lost payload, 1 damaged record, 1 unavailable transcript');
    expect((await setupOutput()).text).toContain('1 lost payload, 1 damaged record, 1 unavailable transcript');
    expect(result.text).toContain('last 7 UTC days (including today)');
    expect(result.text).toContain(`most recent ${new Date(now).toISOString()}`);
    expect(result.text).not.toContain('1 lost plan');
    expect(result.text).toContain('Recorded history cannot be repaired by a command');
    expect(result.text).toContain('clear after 7 UTC days');
    expect(result.text).not.toContain('myco member provision --refresh');
    expect((await output(['--all'])).text).toContain(`Affected repositories or Projects: ${root}`);
  });

  it('tells an administrator what on the server needs them, and says nothing where the server does not answer that', async () => {
    const root = path.join(scratch, 'repos', 'homelab');
    join(personal, root);
    const health = async (answer: object) => {
      const fetch = async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
        if (init?.method !== 'POST') return new Response(null, { status: 405 });
        if (body.id === undefined) return new Response(null, { status: 202 });
        return Response.json({ jsonrpc: '2.0', id: body.id, result: body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : body.method === 'tools/list' ? { tools: [] } : answer });
      };
      deps = { ...deps, cwd: root, fetch };
      return (await output(['--all'])).lines.filter(line => line.includes('Server health'));
    };
    const told = (items: object[], unavailable: object[] = []) => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { result: { items, unavailable, storage: null } } });
    expect(await health(told([{ kind: 'backup_overdue', tone: 'warn', affects: 'database', standing: 'needs_person' }, { kind: 'search_index_behind', tone: 'warn', affects: 'database', standing: 'repairing' }])))
      .toEqual([expect.stringMatching(/WARN .*automatic backups/)]);
    expect(await health(told([{ kind: 'search_index_behind', tone: 'warn', affects: 'database', standing: 'repairing' }]))).toEqual([expect.stringMatching(/: ok /)]);
    expect(await health(told([], [{ kind: 'store_check', affects: 'database' }]))).toEqual([expect.stringMatching(/: not checked /i)]);
    expect(await health(told([{ kind: 'store_check', tone: 'warn', affects: 'database', standing: 'something_newer' }]))).toEqual([expect.stringMatching(/: not checked /i)]);
    const refused = (code: string) => { const refusal = { ok: false, code, error: code }; return { isError: true, content: [{ type: 'text', text: JSON.stringify(refusal) }], structuredContent: refusal }; };
    expect(await health(refused('invalid_input'))).toEqual([]);
    expect(await health(refused('tool_call_failed'))).toEqual([expect.stringMatching(/: not checked /i)]);
  });

  it('reports membership and local credential state without a project, checking only public server health', async () => {
    join(personal);
    recordDefaultDeployment(personal, { mycoHome: home });
    const text = await report();
    expect(text).toContain(personal + ' (default for new repositories)');
    expect(text).toContain('locally unexpired');
    expect(text).toContain('authentication not checked');
    expect(text).not.toContain('A'.repeat(43));
    const credential = (await homeReport(home, deps)).find(check => check.name === 'Credential')!;
    expect(credential.status).toBe('not-checked');
    expect(formatCheck(credential)).toContain('not checked');
    expect(formatCheck(credential)).not.toContain('\x1b[32m');
    expect(text).not.toContain('no member credential resolves for this project');
  });

  it('shows homelab and work routes together, independent of cwd', async () => {
    const homelabRoot = path.join(scratch, 'repos', 'homelab');
    const workRoot = path.join(scratch, 'repos', 'work');
    join(personal, homelabRoot);
    join(work, workRoot);
    recordDefaultDeployment(work, { mycoHome: home });
    recordProvision(home, { serverUrl: personal, agents: [], version: getPluginVersion(), at: now });
    const text = await report();
    expect(text).toContain(homelabRoot + ' → ' + personal + ' / proj_home');
    expect(text).toContain(workRoot + ' → ' + work + ' / proj_work');
    expect(text).toContain('0 event(s) waiting to deliver');
    expect(text).toContain(work + ' (default for new repositories)');
    const rows = await homeReport(home, deps);
    expect(rows.filter(check => check.name === 'Setup')).toHaveLength(1);
    expect(rows.some(check => check.name === 'Agents')).toBe(false);
    expect(text).not.toContain('no provisioning recorded for this Deployment');
  });

  it('surfaces unreadable migration evidence rather than claiming migration completed', async () => {
    fs.mkdirSync(path.join(home, 'groves', 'old'), { recursive: true });
    fs.writeFileSync(path.join(home, 'groves', 'old', 'myco.db'), 'fixture');
    fs.mkdirSync(path.join(home, 'member'), { recursive: true });
    fs.writeFileSync(path.join(home, 'member', 'cutover.json'), '{', { mode: 0o600 });
    expect(useHomeDoctor(home)).toBe(true);
    const check = (await homeReport(home, deps)).find(check => check.name === 'Myco 1.4')!;
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('unavailable');
    expect(check.detail).toContain(path.join(home, 'member', 'cutover.json'));
    expect(helpText(deps)).toBe(MEMBER_USAGE);
  });

  it('reports broken hooks and refused capture with the repair command', async () => {
    join(personal);
    const target = path.join(process.env.HOME!, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '/missing/myco hook session-start --symbiont claude-code --credential registry --myco-managed' }] }] } }));
    recordRefusedHook('no-credential', { mycoHome: home, now, hook: 'stop' });
    const text = await report();
    expect(text).toContain('is missing');
    expect(text).toContain('capture nothing');
    expect((await homeReport(home, deps)).find(check => check.detail.includes('is missing'))?.status).toBe('warn');
    expect((await homeReport(home, deps)).find(check => check.detail.includes('no harness'))?.status).toBe('fail');
    expect(text).toContain('declared no credential source');
    expect(text).toContain('myco member provision');
    const before = fs.readdirSync(path.join(home, 'member', 'refused-hooks'));
    refusedHookChecks(home, now + REFUSED_HOOK_RETENTION_MS + 1);
    expect(fs.readdirSync(path.join(home, 'member', 'refused-hooks'))).toEqual(before);
  });

  it('checks each membership health read-only with a bounded deadline from an unbound folder', async () => {
    join(personal);
    join(work);
    const seen: string[] = [];
    const before = fs.readFileSync(path.join(home, 'member', 'deployments', fs.readdirSync(path.join(home, 'member', 'deployments'))[0]), 'utf8');
    deps.fetch = async (input, init) => {
      seen.push(String(input));
      expect(init?.method).toBe('GET');
      expect(init?.redirect).toBe('error');
      expect(init?.headers).toBeUndefined();
      expect(init?.signal).toBeDefined();
      if (String(input).startsWith(work)) throw new Error('offline');
      return new Response('{}', { status: 200 });
    };
    const rows = await homeReport(home, deps);
    expect(seen.sort()).toEqual([personal + '/health', work + '/health'].sort());
    expect(rows.find(check => check.name === 'Deployment' && check.detail.includes(work))?.status).toBe('fail');
    expect(rows.find(check => check.name === 'Deployment' && check.detail.includes(personal))?.status).toBe('ok');
    expect(fs.readFileSync(path.join(home, 'member', 'deployments', fs.readdirSync(path.join(home, 'member', 'deployments'))[0]), 'utf8')).toBe(before);
    deps.requestTimeoutMs = 10;
    deps.fetch = async (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('deadline')), { once: true });
    });
    const timedOut = (await homeReport(home, deps)).filter(check => check.name === 'Deployment');
    expect(timedOut.map(check => check.status)).toEqual(['fail', 'fail']);
    expect(timedOut.every(check => check.detail.includes('connection problem'))).toBe(true);
  });
});

describe('dated refusal and abandoned address guidance', () => {

  it('preserves long local diagnostics while stripping hostile terminal controls', async () => {
    const { describeWorkerService } = await import('@myco/cli/worker-service.js');
    join(personal, scratch);
    const status = describeWorkerService(personal, deps.worker)!;
    const local = 'x'.repeat(1_000);
    const hostile = '\x1b]0;title\x07\x1b[2J\x00\r' + local;
    fs.mkdirSync(path.dirname(status.errLog), { recursive: true });
    fs.writeFileSync(status.errLog, `${local}\n${hostile}\n`);
    const lines: string[] = [];
    await runMemberVerb('logs', [], { ...deps, stdout: line => lines.push(line) });
    expect(lines).toEqual(expect.arrayContaining([local, ' ]0;title  [2J  ' + local]));
  });

  it('bounds and escapes every refusal field and restores empty kind and event labels', async () => {
    const { MemberSpool, REFUSED_LOG_FILE } = await import('@myco/member/spool.js');
    const { readRegistryEntry } = await import('@myco/member/registry.js');
    join(personal, scratch);
    const spool = new MemberSpool(readRegistryEntry(scratch, home)!, { mycoHome: home });
    const hostile = '\x1b]0;title\x07\x1b[2J\x00\r\nFORGED\x85' + 'x'.repeat(100_000);
    const entries = [hostile, undefined].map(serverCode => ({
      eventId: hostile, sessionId: hostile, kind: hostile, code: hostile, serverCode, reason: hostile, at: now,
    }));
    fs.writeFileSync(path.join(spool.dir, REFUSED_LOG_FILE), [
      ...entries,
      { eventId: '', sessionId: 'unknown', kind: '', code: 'refused', reason: 'unparsable spool line', at: now },
    ].map(entry => JSON.stringify(entry)).join('\n') + '\n');
    const lines: string[] = [];
    expect(await runMemberVerb('logs', [], { ...deps, stdout: line => lines.push(line) })).toBe(true);
    const printed = lines.filter(line => line.startsWith(new Date(now).toISOString()));
    expect(printed).toHaveLength(3);
    for (const line of printed) {
      expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(line.length).toBeLessThanOrEqual(1_100);
    }
    expect(printed[0].match(/…/g)).toHaveLength(5);
    expect(printed[1].match(/…/g)).toHaveLength(5);
    expect(printed[2]).toContain('unknown kind unknown event session unknown: refused: unparsable spool line');
  });
});
