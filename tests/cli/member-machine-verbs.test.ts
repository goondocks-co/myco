/**
 * `myco doctor`, `myco logs`, `myco config` and `myco --help` in a joined
 * project with no 1.4 vault: the member's own wiring and logs, the Deployment's
 * settings over the member credential, and the member's command list — with no
 * vault, Grove, daemon state or database left on the machine.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { runMemberVerb } from '@myco/cli/member-dispatch.js';
import { MEMBER_SETTINGS_ISSUE } from '@myco/cli/member-config.js';
import type { MemberVerb } from '@myco/cli/member-verbs.js';
import { describeWorkerService } from '@myco/cli/worker-service.js';
import { registryEntryPath } from '@myco/member/registry.js';
import { unmemberedDir } from '@myco/member/no-membership.js';
import { MemberSpool } from '@myco/member/spool.js';
import { appendHelperLog } from '@myco/member/helper.js';
import { updateSessionState } from '@myco/member/session-state.js';
import { promptContextLogPrefix } from '@myco/member/context-diagnostics.js';
import type { FetchLike } from '@myco/member/transport.js';
import { memberRig, tempMycoHome, type MemberRig } from '../member/helpers/server.js';
import { recordingFetch, registerTestMember } from '../member/helpers/hooks.js';

const SERVER_URL = 'https://member-test.invalid';
const PROJECT = 'proj_1';

let mycoHome: string;
let checkout: string;
let userHome: string;
const savedHome = process.env.MYCO_HOME;
const savedUserHome = process.env.HOME;

function freshCheckout(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-machine-')));
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

beforeEach(() => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  checkout = freshCheckout();
  userHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-user-')));
  process.env.HOME = userHome;
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
  if (savedUserHome === undefined) delete process.env.HOME; else process.env.HOME = savedUserHome;
});

function legacyArtifacts(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (['.myco', 'groves', 'daemon.json', 'daemon.lock', 'service', 'myco.yaml', 'config.yaml'].includes(entry.name)) found.push(full);
      else if (/\.(db|sqlite)(-wal|-shm)?$/.test(entry.name)) found.push(full);
      if (entry.isDirectory()) walk(full);
    }
  };
  for (const dir of [checkout, mycoHome, userHome]) walk(dir);
  return found;
}

/** Claude Code's global settings file, which is also its hooks file. */
function writeClaudeSettings(settings: Record<string, unknown>): void {
  fs.mkdirSync(path.join(userHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(userHome, '.claude', 'settings.json'), JSON.stringify(settings, null, 2));
}

const join = (rig: Pick<MemberRig, 'token' | 'tokenId' | 'expiresAt'>): void => {
  registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL, root: checkout });
};

/** The worker probe runs no platform command: it reads the unit file, which a fresh home does not have. */
const worker = () => ({ home: userHome, runner: () => ({ status: 1, stdout: '' }) });

async function verb(name: MemberVerb, args: string[], fetchImpl: FetchLike): Promise<{ answered: boolean | null; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origErr = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = ((chunk: unknown) => { err.push(String(chunk)); return true; }) as never;
  try {
    const answered = await runMemberVerb(name, args, {
      cwd: checkout, mycoHome, fetch: fetchImpl, stdout: (l) => out.push(l), stderr: (l) => err.push(l),
      worker: worker(),
    });
    return { answered, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    (process.stderr as unknown as { write: unknown }).write = origErr;
  }
}

const leaf = (rig: MemberRig, name: string, value: unknown): void => {
  rig.env.sqlite.query('INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, ?, ?)').run(name, JSON.stringify(value), Date.now(), 'mem_machine_1');
};

describe('a joined member with no 1.4 vault', () => {

  it('config refuses a Member leaf on get and set, and a Deployment write, and writes nothing', async () => {
    const rig = await memberRig();
    join(rig);
    const spy = recordingFetch(rig.fetch);

    const get = await verb('config', ['get', 'appearance.theme'], spy.fetch);
    expect(get.answered).toBe(false);
    expect(get.stderr).toContain(`appearance.theme is a Member setting, and the 2.0 member does not read Member settings yet (${MEMBER_SETTINGS_ISSUE})`);
    const set = await verb('config', ['set', 'appearance.theme', 'debug'], spy.fetch);
    expect(set.answered).toBe(false);
    expect(set.stderr).toContain('appearance.theme is a Member setting');
    expect(spy.requests).toEqual([]);

    const deploymentWrite = await verb('config', ['set', 'agent.limits.concurrent_runs', '9'], spy.fetch);
    expect(deploymentWrite.answered).toBe(false);
    expect(deploymentWrite.stderr).toContain(`Deployment Settings are written in the dashboard (${SERVER_URL}/settings)`);
    expect(rig.env.sqlite.query("SELECT COUNT(*) AS n FROM deployment_settings WHERE leaf = 'agent.limits.concurrent_runs'").get()).toEqual({ n: 0 });
    expect(legacyArtifacts()).toEqual([]);
  });

  it('config never carries a stored provider credential', async () => {
    const rig = await memberRig();
    join(rig);
    const secret = 'sk-parity-secret-value-that-must-not-cross';
    await deploymentSecretStore(rig.env.db, wrappingKeyFromText(async () => btoa('k'.repeat(32)), 'test')).put('anthropic', secret, 'mem_machine_1', Date.now());
    expect(rig.env.sqlite.query('SELECT COUNT(*) AS n FROM deployment_secrets').get()).toEqual({ n: 1 });
    const spy = recordingFetch(rig.fetch);

    const all = await verb('config', ['get'], spy.fetch);
    expect(all.answered).toBe(true);
    expect(all.stdout).not.toContain(secret);
    const settingsRead = spy.requests.find((r) => r.path === '/members/settings');
    expect(settingsRead).toBeDefined();
    const answer = await (await rig.fetch('https://s/members/settings', { method: 'POST', headers: { ...rig.headers(), 'content-type': 'application/json' }, body: '{}' })).text();
    expect(answer).toContain('"persisted":true');
    expect(answer).not.toContain(secret);
  });

  it('the settings read strips userinfo, query and fragment from every URL a leaf holds, and creates no Project whatever the request names', async () => {
    const rig = await memberRig();
    join(rig);
    const shapes: Record<string, [string, string]> = {
      'embedding.base_url': ['reader:hunter2@llm.internal:8080/v1?key=sk-inline', 'llm.internal:8080/v1'],
      'embedding.provider': ['//reader:hunter2@h.example/p?q=sk-inline', '//h.example/p'],
      'instructions.template': [
        'See {"url":"https://reader:hunter2@h.example/p?key=sk-inline"} and https://docs.example/guide?token=sk-inline, or mail bob@example.com.',
        'See {"url":"https://h.example/p"} and https://docs.example/guide, or mail bob@example.com.',
      ],
      'agent.limits.concurrent_runs': ['https://h.example/p?x=a@b', 'https://h.example/p'],
    };
    for (const [name, [stored]] of Object.entries(shapes)) leaf(rig, name, stored);
    const projects = rig.rows('projects');

    const res = await rig.fetch('https://s/members/settings', { method: 'POST', headers: { ...rig.headers({ 'x-myco-project': 'proj_never_seen' }), 'content-type': 'application/json' }, body: '{}' });
    const text = await res.text();
    const leaves = (JSON.parse(text) as { leaves: Array<{ leaf: string; value: unknown; updatedBy: string | null }> }).leaves;
    for (const [name, [, shown]] of Object.entries(shapes)) {
      expect({ name, value: leaves.find((l) => l.leaf === name)?.value }).toEqual({ name, value: shown });
    }
    expect(leaves.some((l) => l.leaf.startsWith('agent.provider.'))).toBe(false);
    expect(leaves.find((l) => l.leaf === 'embedding.base_url')?.updatedBy).toBe('mem_machine_1');
    for (const hidden of ['hunter2', 'reader', 'sk-inline', 'frag']) expect(text).not.toContain(hidden);
    expect(rig.rows('projects')).toBe(projects);
    expect(rig.env.sqlite.query("SELECT COUNT(*) AS n FROM projects WHERE project_id = 'proj_never_seen'").get()).toEqual({ n: 0 });

    const shown = await verb('config', ['get', 'embedding.base_url'], rig.fetch);
    expect(shown.stdout.split('\n')[0]).toBe('llm.internal:8080/v1');
    expect(shown.stdout).not.toContain('hunter2');
  });

  it('doctor and config name a membership whose entry cannot be read, never reach the credential resolver, and record no missed capture', async () => {
    const rig = await memberRig();
    join(rig);
    const entry = registryEntryPath(checkout, mycoHome);
    fs.writeFileSync(entry, '{ not json');
    const spy = recordingFetch(rig.fetch);

    const doctor = await verb('doctor', ['--all'], spy.fetch);
    expect(doctor.answered).toBe(false);
    expect(doctor.stdout).toMatch(new RegExp(`Membership: FAIL .*this project's membership could not be read: ${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    const config = await verb('config', ['get'], spy.fetch);
    expect(config.answered).toBe(false);
    expect(config.stderr).toContain(`myco config: this project's membership could not be read: ${entry}`);
    expect(doctor.stderr + config.stderr).not.toContain('no registry entry');
    expect(spy.requests.map(request => request.path)).toEqual(['/health']);
    expect(fs.existsSync(unmemberedDir(mycoHome))).toBe(false);
    expect(legacyArtifacts()).toEqual([]);
  });

  it('logs shows the worker\'s own log files and the events the Deployment refused, not a daemon log', async () => {
    const rig = await memberRig();
    join(rig);
    const status = describeWorkerService(SERVER_URL, { ...worker(), mycoHome })!;
    fs.mkdirSync(path.dirname(status.outLog), { recursive: true });
    fs.writeFileSync(status.outLog, ['worker attached', 'claimed run r_1', 'run r_1 ended'].join('\n') + '\n');
    const prefix = promptContextLogPrefix(SERVER_URL, PROJECT);
    for (const line of [
      `${prefix}older prompt`,
      `${prefix}session sess-1 prompt p1 answered empty; skipped: spores:empty`,
      `${prefix}session sess-1 prompt p2 refused: parse; server\u001b[31mtext`,
    ]) appendHelperLog(mycoHome, PROJECT, line, SERVER_URL);
    appendHelperLog(mycoHome, PROJECT, `${promptContextLogPrefix(SERVER_URL, PROJECT, { memberId: 'mem_another' })}other person`, SERVER_URL);
    appendHelperLog(mycoHome, 'proj_2', `${prefix}other project`, SERVER_URL);
    appendHelperLog(mycoHome, PROJECT, `${prefix}other deployment`, 'https://other-deployment.invalid');
    const spool = new MemberSpool({ projectId: PROJECT, serverUrl: SERVER_URL }, { mycoHome });
    updateSessionState(spool.dir, 'of-another', (state) => { state.memberId = 'mem_another'; });
    spool.appendRefused({ eventId: 'event-of-another', sessionId: 'of-another', kind: 'prompt', code: 'parse', reason: 'their words', at: 1 });
    spool.appendRefused({ eventId: '0f0e0d0c-0b0a-4908-8706-050403020100', sessionId: 'sess-1', kind: 'session.start', code: 'parse', reason: 'bad', at: Date.UTC(2026, 8, 24) });

    const ran = await verb('logs', ['--tail', '2'], rig.fetch);

    expect(ran.stderr).toBe('');
    expect(ran.answered).toBe(true);
    expect(ran.stdout).toContain(`=== worker output (${SERVER_URL}): ${status.outLog} ===`);
    expect(ran.stdout).toContain('claimed run r_1\nrun r_1 ended');
    expect(ran.stdout).not.toContain('worker attached');
    expect(ran.stdout).toContain(`=== worker errors (${SERVER_URL}): ${status.errLog} ===\n  (no log yet)`);
    expect(ran.stdout).toContain('2026-09-24T00:00:00.000Z session.start 0f0e0d0c-0b0a-4908-8706-050403020100 session sess-1: parse');
    expect(ran.stdout).toContain('=== prompt context (proj_1):');
    expect(ran.stdout).toContain('prompt p1 answered empty; skipped: spores:empty');
    expect(ran.stdout).toContain('server [31mtext');
    expect(ran.stdout).toContain('prompt p2 refused: parse');
    expect(ran.stdout).not.toContain('\u001b');
    expect(ran.stdout).not.toContain('older prompt');
    expect(ran.stdout).not.toContain('other project');
    expect(ran.stdout).not.toMatch(/other person|of-another|their words/);
    expect(ran.stdout).not.toContain('other deployment');
    expect(ran.stdout).not.toContain('daemon.log');
    appendHelperLog(mycoHome, PROJECT, `${prefix}context for sess-1 prompt p3 not served (retry)`, SERVER_URL);
    appendHelperLog(mycoHome, PROJECT, `${prefix}context prefetch failed: server\u001b[31mtext`, SERVER_URL);
    const failures = await verb('logs', ['--tail', '2'], rig.fetch);
    expect(failures.stdout).toContain('prompt p3 not served (retry)');
    expect(failures.stdout).toContain('context prefetch failed: server [31mtext');
    expect(failures.stdout).not.toContain('\u001b');
    expect(legacyArtifacts()).toEqual([]);

    const bad = await verb('logs', ['--tail', 'x'], rig.fetch);
    expect(bad.answered).toBe(false);
    expect(bad.stderr).toContain('Usage: myco logs');
  });

  it('doctor does not count 1.4 capture as the member\'s, whatever else in the file carries a credential flag', async () => {
    const rig = await memberRig();
    join(rig);
    writeClaudeSettings({
      permissions: { allow: ['Bash(myco tool call --credential registry:*)'] },
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'myco-run hook session-start' }] }] },
    });

    const ran = await verb('doctor', ['--all'], rig.fetch);

    expect(ran.stdout).toMatch(/Capture: WARN Claude Code still uses Myco 1\.4 capture\./);
    expect(ran.stdout).toMatch(/Claude Code's global hooks .* are Myco's 1\.4 capture, not the member's/);
    expect(ran.stdout).toMatch(/Capture: FAIL No agent on this machine captures sessions\./);
    expect(ran.stdout).toContain('no harness on this machine captures for the member');
    expect(ran.stdout).not.toContain('captures for the member from');
  });
});
