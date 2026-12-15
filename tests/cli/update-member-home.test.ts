import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { defaultDeploymentPath, recordDefaultDeployment } from '@myco/member/default-deployment.js';
/**
 * `myco update` in a member home refreshes the agents the member's provisioning recorded, for the Deployment it
 * recorded, and runs none of 1.4's machine-wide passes over it (#1478, #1499). A home with no record is told how to set
 * its agents up, once, and nothing is set up on its own.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run as runMember, runProvision } from '@myco/cli/member.js';
import { unboundedBudget } from '@myco/member/budget.js';
import { refreshMembership } from '@myco/member/refresh.js';
import { run } from '@myco/cli/update.js';
import { readDeploymentMembership, writeDeploymentMembership } from '@myco/member/registry.js';
import { readProvisionRecord, recordProvision } from '@myco/symbionts/member-provision-record.js';
import { getPluginVersion } from '@myco/version.js';
import { claimSubsystem, readClaim, resolveClaimsHome, SYMBIONT_CONFIG_SUBSYSTEM } from '@myco/member/subsystem-claim.js';

let home: string;
let agentHome: string;
const saved = { HOME: process.env.HOME, MYCO_HOME: process.env.MYCO_HOME };
const settings = () => path.join(agentHome, '.claude', 'settings.json');
const member = (serverUrl: string) =>
  writeDeploymentMembership({ serverUrl, token: serverUrl === 'https://myco.example' ? 'A'.repeat(43) : 'B'.repeat(43), machineId: 'm1', joinedAt: 1, updatedAt: 1 } as never, { mycoHome: home });
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-update-member-')));
  agentHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-update-agents-')));
  process.env.HOME = agentHome;
  process.env.MYCO_HOME = home;
  fs.mkdirSync(path.join(agentHome, '.claude'), { recursive: true });
  member('https://myco.example');
  recordDefaultDeployment('https://myco.example', { mycoHome: home });
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(agentHome, { recursive: true, force: true });
});

/** A Deployment that refuses the renewal, then answers it once it is updated too. */
const refusedRenewal = (serverUrl: string) => refreshMembership(serverUrl, { mycoHome: home, force: true, budget: unboundedBudget(), fetch: async () => new Response(null, { status: 401 }) });
const SUCCESSOR = MYCO_TOKENS.member.format('S'.repeat(43));
const updatedDeployment = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => new Request(input, init).url.endsWith('/tokens/refresh')
  ? Response.json({ refreshed: true, token: SUCCESSOR, tokenId: 'tok_successor', expiresAt: Date.now() + 86_400_000, refreshAfter: Date.now() + 43_200_000 }) : new Response(null, { status: 404 });

async function update(args: string[] = [], env?: NodeJS.ProcessEnv): Promise<string> {
  const lines: string[] = [];
  const consoleLog = spyOn(console, 'log').mockImplementation((...args) => { lines.push(args.join(' ') + '\n'); });
  const log = spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
  try { await run(args, { resolveRefs: async () => null, repairRenewals: () => runMember(['repair-renewals'], { mycoHome: home, fetch: updatedDeployment }), refreshMember: async () => { if (!runProvision(['--refresh'], { mycoHome: home, cwd: agentHome, env })) throw new Error('refresh failed'); } }); } finally { log.mockRestore(); consoleLog.mockRestore(); }
  return lines.join('');
}

it('sets up again the agents provisioning recorded, with this build, and writes no 1.4 update stamp', async () => {
  recordProvision(home, { version: '2.0.0-beta.0', serverUrl: 'https://myco.example', agents: ['claude-code'] });
  expect(await update()).toContain('Capture is set up for Claude Code.');
  expect(fs.readFileSync(settings(), 'utf8')).toContain('--credential registry');
  expect(readProvisionRecord(home)).toMatchObject({ version: getPluginVersion(), agents: ['claude-code'] });
  expect(fs.existsSync(path.join(home, 'last-update-version'))).toBe(false);
});

it('reports a damaged membership and still refreshes the healthy home and its agents', () => {
  const errors: string[] = [];
  recordProvision(home, { version: '2.0.0-beta.0', serverUrl: 'https://myco.example', agents: ['claude-code'] });
  writeDeploymentMembership({ serverUrl: 'https://broken.invalid', token: 'invalid', machineId: 'm2', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  const prior = process.exitCode;
  try {
    expect(runProvision(['--refresh'], { mycoHome: home, cwd: agentHome, stderr: line => errors.push(line) })).toBe(false);
    expect(process.exitCode).toBe(2);
    expect(errors.join(' ')).toContain('Could not upgrade 1');
    expect(readDeploymentMembership('https://myco.example', home)?.token).toBe(MYCO_TOKENS.member.format('A'.repeat(43)));
    expect(readProvisionRecord(home)).toMatchObject({ version: getPluginVersion(), agents: ['claude-code'] });
  } finally { process.exitCode = prior; }
});

it('explicit skip still refreshes agents and releases the binary lease before provisioning', async () => {
  recordProvision(home, { version: '2.0.0-beta.0', serverUrl: 'https://myco.example', agents: ['claude-code'] });
  const bare = 'e'.repeat(43);
  const said = await update(['--skip-binary'], { MYCO_MEMBER_TOKEN: bare });
  expect(said).toContain('token:mint --non-rotating');
  expect(said).toContain('replace MYCO_MEMBER_TOKEN');
  expect(said).not.toContain(bare);
  expect(readDeploymentMembership('https://myco.example', home)?.token).toBe(MYCO_TOKENS.member.format('A'.repeat(43)));
  expect(said).toContain('binary update skipped (--skip-binary requested)');
  expect(said).toContain('Capture is set up for Claude Code.');
  expect(fs.readFileSync(settings(), 'utf8')).toContain('--credential registry');
});

it('repairs a refused renewal but preserves global config and skill links under a peer claim until --claim explicitly transfers it', async () => {
  recordProvision(home, { version: '2.0.0-beta.0', serverUrl: 'https://myco.example', agents: ['claude-code'] });
  const peer = path.join(agentHome, 'peer-home');
  fs.mkdirSync(peer);
  claimSubsystem(SYMBIONT_CONFIG_SUBSYSTEM, peer);
  const bytes = '{"userSetting": true}\n';
  fs.writeFileSync(settings(), bytes);
  const previousClaimsHome = process.env.MYCO_CLAIMS_HOME;
  process.env.MYCO_CLAIMS_HOME = path.join(home, 'fake-claims');
  await refusedRenewal('https://myco.example');
  try {
    expect(await update(['--skip-binary'])).toContain(`global agent setup is managed by ${peer}`);
    expect(readDeploymentMembership('https://myco.example', home)?.token).toBe(SUCCESSOR);
    expect(fs.readFileSync(settings(), 'utf8')).toBe(bytes);
    expect(fs.existsSync(path.join(agentHome, '.claude.json'))).toBe(false);
    expect(fs.existsSync(path.join(agentHome, '.claude', 'skills'))).toBe(false);
    expect(readClaim(SYMBIONT_CONFIG_SUBSYSTEM)?.owner).toBe(peer);
    const said = await update(['--skip-binary', '--claim']);
    expect(said).toContain('now manages this machine');
    expect(readClaim(SYMBIONT_CONFIG_SUBSYSTEM, resolveClaimsHome())?.owner).toBe(home);
    expect(fs.readFileSync(settings(), 'utf8')).toContain('--credential registry');
    expect(fs.existsSync(path.join(agentHome, '.claude.json'))).toBe(true);
    expect(fs.readdirSync(path.join(agentHome, '.claude', 'skills')).length).toBeGreaterThan(0);
  } finally {
    if (previousClaimsHome === undefined) delete process.env.MYCO_CLAIMS_HOME; else process.env.MYCO_CLAIMS_HOME = previousClaimsHome;
    process.exitCode = 0;
  }
});

describe('repairing refused renewals', () => {
  const held = ['https://myco.example', 'https://two.example'];
  const repair = async (args: string[], deps: Parameters<typeof runMember>[1]): Promise<string[]> => {
    const lines: string[] = [];
    const prior = process.exitCode;
    try { await runMember(args, { mycoHome: home, cwd: agentHome, stdout: line => lines.push(line), stderr: line => lines.push(`stderr: ${line}`), ...deps }); } finally { process.exitCode = prior ?? 0; }
    return lines;
  };
  const recovered = () => held.filter(serverUrl => readDeploymentMembership(serverUrl, home)?.token === SUCCESSOR);
  beforeEach(async () => { member(held[1]!); for (const serverUrl of held) await refusedRenewal(serverUrl); });

  it('reaches the second Deployment on the next pass while the first stays unavailable, with no Deployment chosen for agent setup', async () => {
    fs.rmSync(defaultDeploymentPath(home));
    let clock = Date.now();
    let down: string | undefined;
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const { origin } = new URL(new Request(input, init).url);
      if (origin !== (down ??= origin)) return updatedDeployment(input, init);
      clock += 60_000;
      throw new Error('unavailable');
    };
    const pass = async () => (await repair(['provision', '--refresh'], { now: () => clock, fetch })).filter(line => line.startsWith('Token renewal for'));
    expect((await pass()).join()).toMatch(/myco\.example.*two\.example|two\.example.*myco\.example/);
    expect(await pass()).toEqual([expect.stringContaining(down!)]);
    expect(recovered()).toEqual(held.filter(serverUrl => serverUrl !== down));
  });

  for (const [change, next] of [['a membership due for ordinary renewal', { expiresAt: 1 }], ['a replay another build met', { refreshTerminal: true, refreshTerminalReason: 'replayed', refreshTerminalBy: 'another' }],
    ['an expiry another build met', { refreshTerminal: true, refreshTerminalReason: 'refused', refreshTerminalBy: 'another' }]] as const) it(`asks nothing of a Deployment that came to hold ${change} during the pass`, async () => {
    await repair(['repair-renewals'], { fetch: async (input, init) => {
      const { origin } = new URL(new Request(input, init).url);
      if (recovered().length === 0) writeDeploymentMembership({ serverUrl: held.find(serverUrl => serverUrl !== origin)!, token: MYCO_TOKENS.member.format('R'.repeat(43)), machineId: 'm1', joinedAt: 1, updatedAt: 1, ...next }, { mycoHome: home, locked: true });
      return updatedDeployment(input, init);
    } });
    expect(recovered()).toHaveLength(1);
  });

  it('says on its output that a refusal became final, and why', async () => {
    const lines = await repair(['repair-renewals'], { fetch: async (input, init) => new Request(input, init).url.startsWith(held[0]!)
      ? Response.json({ error: 'unauthorized', code: 'lineage_replayed' }, { status: 401 }) : Response.json({ refreshed: false, code: 'lineage_expired', reason: 'ended' }) });
    expect(lines.sort()).toEqual([expect.stringContaining(`${held[0]} was used from two places`), expect.stringContaining(`${held[1]} has ended`)]);
  });

  it('refuses, asking nothing, without a home named for it or with an argument', async () => {
    for (const [args, deps] of [[[], { mycoHome: undefined, env: {} }], [['extra'], {}]] as const)
      expect(await repair(['repair-renewals', ...args], { fetch: updatedDeployment, ...deps })).toEqual([expect.stringMatching(/^stderr: .*Run `myco update`/)]);
    expect(recovered()).toEqual([]);
  });
});

it('sets up nothing where no provisioning is recorded, and says how, once', async () => {
  expect(await update()).toContain('Myco has not set up your agents on this machine; run `myco member provision` to set them up.');
  expect(fs.existsSync(settings())).toBe(false);
  expect(readProvisionRecord(home)?.agents).toEqual([]);
  expect(await update()).not.toContain('run `myco member provision` to set them up');
  expect(fs.existsSync(settings())).toBe(false);
});

it('refreshes for the Deployment the record names where the home is a member of two and no folder names one', async () => {
  member('https://two.example');
  recordProvision(home, { version: '2.0.0-beta.0', serverUrl: 'https://two.example', agents: ['claude-code'] });
  const said = await update();
  expect(said).toContain('Capture is set up for Claude Code.');
  expect(said).not.toContain('--server');
  expect(fs.readFileSync(path.join(agentHome, '.claude.json'), 'utf8')).toContain('https://two.example');
  expect(readProvisionRecord(home)).toMatchObject({ serverUrl: 'https://two.example', agents: ['claude-code'] });
});
