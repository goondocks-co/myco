import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { publishFixtureDocuments } from '../myco-server/helpers/fixtures.js';
/**
 * The sandbox path: one environment variable, no local configuration, and a
 * machine that captures.
 *
 * The gate #1158 names is here — a runtime holding only a join code reaches the
 * Deployment and lands a session and its plan. The second gate is the race: two
 * hooks starting together must BOTH capture, on one credential, from one
 * single-use code.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { ENV_JOIN_CODE } from '@myco/member/constants.js';
import { ensureJoinedFromCode, exchangeJoinCode, parseJoinCode, JOIN_CODE_REFUSALS } from '@myco/member/join-code.js';
import { readDeploymentMembership, readRegistryEntry } from '@myco/member/registry.js';
import { tempMycoHome, unjoinedRig } from './helpers/server.js';
import { registerTestMember } from './helpers/hooks.js';
import {  } from '@myco-server-worker/ingest/parse.js';
import { runHook } from './helpers/hooks.js';
import { ENV_MEMBER_TOKEN, ENV_PROJECT, ENV_SERVER_URL, parseCredentialFlag, resolveCredential, resolveMemberProjectRoot, type CredentialSource } from '@myco/member/credential.js';
import { NO_RUNTIME_CLAIMS } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';
import { run as runSettings } from '@myco/cli/settings.js';

const KEY = MYCO_TOKENS.invitation.format('k'.repeat(43));

describe('reading a join code', () => {
  it('names what is wrong with every link it refuses, and refuses each on the string alone', () => {
    const cases: Array<[string, keyof typeof JOIN_CODE_REFUSALS]> = [
      ['not a url at all', 'not_a_url'],
      ['http://myco.example.com/join#' + KEY, 'not_https'],
      ['https://myco.example.com/enroll#' + KEY, 'wrong_path'],
      ['https://myco.example.com/join', 'no_key'],
      ['https://myco.example.com/join#short', 'key_grammar'],
    ];
    for (const [value, error] of cases) expect({ value, parsed: parseJoinCode(value) }).toEqual({ value, parsed: { error } });
  });
});

describe('spending a join code', () => {
  it('reports an answer that is not a JSON object as unreadable, rather than throwing out of the hook', async () => {
    for (const body of ['null', '[]', '', 'not json']) {
      const answer = (() => Promise.resolve(new Response(body, { status: 421 }))) as unknown as typeof fetch;
      const result = await exchangeJoinCode({ serverUrl: 'https://s', key: KEY }, { fetch: answer, machineId: 'm' });
      expect({ body, result }).toMatchObject({ body, result: { ok: false, code: 'unreadable' } });
    }
  });
});

describe('a sandbox holding only a join code', () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-join-'));
    env = {};
  });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  it('lets BOTH of two hooks starting together capture, on the one credential the single-use code yields', async () => {
    const r = unjoinedRig();
    const issued = await issueEnrollmentAuthority(r.env.db, Date.now(), { issuer: { kind: 'operator' }, projectId: 'proj_1', memberId: 'mem_machine_1' });
    env[ENV_JOIN_CODE] = `https://s/join#${issued.key}`;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-root-'));

    const both = [0, 1].map(() => ensureJoinedFromCode({ env, mycoHome: home, root, fetch: r.fetch as typeof fetch, machineId: 'machine_sandbox' }));
    await Promise.all(both);

    // One exchange, one credential — and a membership every hook can read.
    expect(r.rows('member_credentials')).toBe(1);
    expect(readDeploymentMembership('https://s', home)?.token).toBeTruthy();
    expect(readRegistryEntry(root, home)?.projectId).toBe('proj_1');
    fs.rmSync(root, { recursive: true, force: true });
  });
});

/**
 * The gate #1158 names, at the level it names it: a real hook, driven the way
 * the CLI dispatcher drives one, on a machine holding nothing but a join code.
 *
 * Nothing here writes a registry entry first. If the exchange does not happen
 * the hook resolves no credential and lands nothing, so every assertion below
 * is downstream of the redemption actually working.
 */
describe('a hook on a machine holding only a join code', () => {
  let mycoHome: string;
  let rig: ReturnType<typeof unjoinedRig>;
  const savedHome = process.env.MYCO_HOME;
  const savedCode = process.env[ENV_JOIN_CODE];

  const transcriptWithPlan = (sessionId: string): string => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-join-tx-')), `${sessionId}.jsonl`);
    fs.writeFileSync(file, [
      { type: 'user', uuid: 'u1', promptId: 'p1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'typed prompt' }] } },
      { type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'a plan <ultraplan>\n# Sandbox Plan\n\nstep one\n</ultraplan> done' }], stop_reason: 'end_turn' } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    return file;
  };

  beforeEach(async () => {
    mycoHome = tempMycoHome();
    process.env.MYCO_HOME = mycoHome;
    rig = unjoinedRig();
    const issued = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, projectId: 'proj_1', memberId: 'mem_machine_1' });
    process.env[ENV_JOIN_CODE] = `https://s/join#${issued.key}`;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.MYCO_HOME; else process.env.MYCO_HOME = savedHome;
    if (savedCode === undefined) delete process.env[ENV_JOIN_CODE]; else process.env[ENV_JOIN_CODE] = savedCode;
  });

  it('redeems the code and lands a session and its plan, with no registry entry to start from', async () => {
    const session = 'sess-join-code-1';
    const tx = transcriptWithPlan(session);
    expect(readRegistryEntry(resolveMemberProjectRoot(), mycoHome)).toBe(null);

    await runHook('session-start', { session_id: session, transcript_path: tx, cwd: '/work/repo' }, { helpers: 'run', fetch: rig.fetch });
    await runHook('stop', { session_id: session, transcript_path: tx, last_assistant_message: '' }, { helpers: 'run', fetch: rig.fetch });
    // The segment the hook shipped is read by the Deployment's parse, which writes the plan.
    for (let pass = 0; pass < 20 && (await publishFixtureDocuments(rig.env.serverEnv, Date.now())).changed > 0; pass += 1) { /* until nothing is pending */ }

    expect(rig.env.sqlite.query(`SELECT project_id FROM sessions WHERE session_id = ?`).get(session)).toEqual({ project_id: 'proj_1' });
    expect(rig.env.sqlite.query(`SELECT title, content FROM plans`).get()).toEqual({ title: 'Sandbox Plan', content: '# Sandbox Plan\n\nstep one' });
    expect(rig.rows('member_credentials')).toBe(1);
    fs.rmSync(path.dirname(tx), { recursive: true, force: true });
  });
});

/**
 * The documented sandbox (#1460): the hooks `myco settings` emits, which
 * declare `--credential env`, and a `MYCO_JOIN_CODE` — with none of the env
 * triplet set. The first hook redeems the code and captures on it; the second
 * captures on the same credential.
 *
 * And the rule the code's single use imposes: a hook spends the code only when
 * it will capture on what the code yields. Spent and not captured is the
 * failure this gates — a code gone and a machine that never captures.
 */
describe('the emitted sandbox settings with a join code', () => {
  let mycoHome: string;
  let rig: ReturnType<typeof unjoinedRig>;
  const KEYS = ['MYCO_HOME', ENV_JOIN_CODE, ENV_SERVER_URL, ENV_MEMBER_TOKEN, ENV_PROJECT] as const;
  const saved: Record<string, string | undefined> = {};

  /** The credential source the emitted SessionStart hook command declares. */
  const emittedSource = (): CredentialSource | null => {
    const out: string[] = [];
    runSettings(['--harness', 'claude-code', '--project', 'proj_1'], { stdout: (l) => out.push(l), stderr: () => {} });
    const settings = JSON.parse(out.join('\n')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    return parseCredentialFlag(settings.hooks.SessionStart[0].hooks[0].command.split(/\s+/));
  };

  /** A session's hook input, with the transcript a real session-start names. */
  const sessionInput = (sessionId: string): Record<string, unknown> => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-join-env-tx-')), `${sessionId}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'typed prompt' }] } })}\n`);
    return { session_id: sessionId, transcript_path: file, cwd: '/work/repo' };
  };

  const spent = (id: string): boolean =>
    (rig.env.sqlite.query(`SELECT used_at FROM enrollment_authorities WHERE id = ?`).get(id) as { used_at: number | null }).used_at !== null;
  const landed = (session: string): boolean =>
    rig.env.sqlite.query(`SELECT 1 FROM sessions WHERE session_id = ?`).get(session) !== null;

  beforeEach(async () => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    mycoHome = tempMycoHome();
    process.env.MYCO_HOME = mycoHome;
    rig = unjoinedRig();
  });
  afterEach(() => {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  it('delivers each session at its turn\'s end, in the hook, and never starts a helper that ends with the sandbox; a second session uses the same credential', async () => {
    const source = emittedSource();
    expect(source).toBe('env');
    const issued = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, projectId: 'proj_1', memberId: 'mem_machine_1' });
    process.env[ENV_JOIN_CODE] = `https://s/join#${issued.key}`;
    const noStart = () => { throw new Error('a sandbox\'s hook started a helper'); };
    const turn = async (session: string) => {
      const input = sessionInput(session);
      const start = await runHook('session-start', input, { fetch: rig.fetch, credential: source, helperSpawn: noStart });
      expect(start.stderr).not.toContain('no capture');
      // The code is redeemed on the first hook; what it captured waits for the turn's end.
      expect(landed(session)).toBe(false);
      const stop = await runHook('stop', { ...input, hook_event_name: 'Stop', last_assistant_message: 'x' }, { fetch: rig.fetch, credential: source, helperSpawn: noStart });
      expect([...start.starts, ...stop.starts]).toEqual([]);
      expect(landed(session)).toBe(true);
    };

    await turn('sess-env-code-1');
    expect(spent(issued.id)).toBe(true);
    const credential = readRegistryEntry(resolveMemberProjectRoot(), mycoHome);
    expect(credential?.projectId).toBe('proj_1');

    await turn('sess-env-code-2');
    expect(rig.rows('member_credentials')).toBe(1);
    expect(readRegistryEntry(resolveMemberProjectRoot(), mycoHome)?.token).toBe(credential?.token);
  });

  it('never captures on a binding the home holds for another Deployment, and leaves that binding and the code alone', async () => {
    // The home already binds this root to Deployment A — a laptop's, or one a devcontainer mounts.
    const laptopToken = await memberRigToken(rig);
    const bound = registerTestMember({ mycoHome, token: laptopToken, projectId: 'proj_1', serverUrl: 'https://a.example' });
    const issued = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, projectId: 'proj_1', memberId: 'mem_machine_1' });
    process.env[ENV_JOIN_CODE] = `https://s/join#${issued.key}`;
    const dialled: string[] = [];
    const watching = ((input: string | URL | Request, init?: RequestInit) => {
      dialled.push(new URL(input instanceof Request ? input.url : String(input)).origin);
      return rig.fetch(input, init);
    }) as typeof fetch;

    const ran = await runHook('session-start', sessionInput('sess-env-code-elsewhere'), { fetch: watching, credential: 'env' });

    expect(dialled).toEqual([]);
    expect(ran.stderr).toContain('MYCO_JOIN_CODE names https://s, but');
    expect(ran.stderr).toContain('is joined to https://a.example');
    expect(ran.stderr).toContain('the code is not redeemed. Give the sandbox a MYCO_HOME of its own');
    expect({ landed: landed('sess-env-code-elsewhere'), spent: spent(issued.id) }).toEqual({ landed: false, spent: false });
    expect(readRegistryEntry(bound.root, mycoHome)?.serverUrl).toBe('https://a.example');
    expect(resolveCredential('env', { mycoHome })).toBeNull();

    // A registry hook reads the binding it declares, and says it is leaving the code alone.
    const registry = await runHook('session-start', sessionInput('sess-registry-elsewhere'), { fetch: watching, credential: 'registry' });
    expect(registry.stderr).toContain('the code is not redeemed');
    expect(dialled.every((origin) => origin === 'https://a.example')).toBe(true);
    expect(spent(issued.id)).toBe(false);
  });
});

/** A member token on the rig's Deployment for `proj_1`, as an orchestrator mints one for the env triplet. */
async function memberRigToken(rig: ReturnType<typeof unjoinedRig>): Promise<string> {
  rig.env.sqlite.query(`INSERT OR IGNORE INTO members (id,label,created_at,revoked_at) VALUES ('mem_orchestrated','orchestrated',0,NULL)`).run();
  const { token } = await issueMemberToken(rig.env.db, { memberId: 'mem_orchestrated', machineId: 'machine_orchestrated' }, Date.now(), null, NO_RUNTIME_CLAIMS, { rotates: false });
  return token;
}
