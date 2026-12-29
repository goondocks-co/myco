import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { recordDefaultDeployment } from '@myco/member/default-deployment.js';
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
import { projectsDir, readDeploymentMembership, writeDeploymentMembership, REGISTRY_VERSION, writeRegistryEntry } from '@myco/member/registry.js';
import { PERSON_READS_ENV, repairMemberRenewals } from '@myco/member/refresh-setup.js';
import { readProvisionRecord, recordProvision } from '@myco/symbionts/member-provision-record.js';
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

  it('says which repositories a server that refuses this machine is about, where it is signed in to others', async () => {
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: held[1]!, token: 'B'.repeat(43), root: '/work/diary', machineId: 'm1', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
    for (const serverUrl of held) await refusedRenewal(serverUrl);
    const said = await repair(['repair-renewals'], { terminal: true, fetch: async () => new Response(null, { status: 401 }) });
    expect(said.find((line) => line.includes(`not being delivered to ${held[1]}`))).toEndWith(' This is only about /work/diary.');
    expect(said.find((line) => line.includes(`not being delivered to ${held[0]}`))).toEndWith(' No repository here sends to it.');
    // A connection that can't be read may be to either server, and neither line claims otherwise.
    fs.writeFileSync(path.join(projectsDir(home), 'damaged.json'), '{', { mode: 0o600 });
    const unsure = await repair(['repair-renewals'], { terminal: true, fetch: async () => new Response(null, { status: 401 }) });
    expect(unsure.find((line) => line.includes(`not being delivered to ${held[1]}`))).toContain(' This is about /work/diary; some connections');
    expect(unsure.join('\n')).not.toContain('No repository here sends to it.');
  });

  it('names those repositories through `myco update` too, for a person and not for an agent', async () => {
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: held[1]!, token: 'B'.repeat(43), root: '/work/diary', machineId: 'm1', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
    for (const serverUrl of held) await refusedRenewal(serverUrl);
    // What the installed release is handed when `myco update` runs it.
    const binary = path.join(home, 'installed');
    const handed = path.join(home, 'handed');
    fs.writeFileSync(binary, ['#!/bin/sh', `echo $${PERSON_READS_ENV} > '${handed}'`, 'exit 0', ''].join('\n'), { mode: 0o755 });
    for (const person of [true, false]) {
      await repairMemberRenewals(binary, home, person);
      const env = { MYCO_HOME: home, [PERSON_READS_ENV]: fs.readFileSync(handed, 'utf8').trim() };
      const said = await repair(['repair-renewals'], { env, fetch: async () => new Response(null, { status: 401 }) });
      expect(said.some((line) => line.includes('/work/diary'))).toBe(person);
    }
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
