import { describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { harnessHistory, withHarnessHome } from '../member/helpers/history-fakes.js';
import { run as login } from '@myco/cli/login.js';
import { runJoin } from '@myco/cli/member.js';
import { acceptsJoining } from '../helpers/accepting.js';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { readDeploymentMembership, readRegistryEntry } from '@myco/member/registry.js';
import { unjoinedRig } from '../member/helpers/server.js';
import { run } from '@myco/cli/import.js';

describe('the import verb', () => {

  it('refuses a mistyped dry run without echoing its argument', async () => {
    const errors: string[] = [];
    const mistyped = await run(['--dry-rnu', 'a-private-value'], { stdout: (l) => errors.push(l), stderr: (l) => errors.push(l) });
    expect(mistyped).toBe(false);
    expect(errors.at(-1)).toContain('--dry-rnu');
    expect(errors.join('\n')).not.toContain('a-private-value');
  });
});

describe('the join paths', () => {
  // `waiting`: the Deployment answers the import plan 503. `failed`: the plan takes the session, and reading it to ship
  // throws a defect, not a refusal.
  for (const outcome of ['waiting', 'failed'] as const) it(`an import that ${outcome === 'waiting' ? 'is still waiting' : 'fails'} never fails member join`, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-import-signin-'));
    const root = path.join(home, 'repo');
    fs.mkdirSync(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    const rig = unjoinedRig();
    const lines: string[] = [];
    const history = harnessHistory(home, root);
    const restoreHome = withHarnessHome(home);
    const plans: string[] = [];
    const deployment = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname !== '/import/plan') return rig.fetch(request);
      plans.push(request.url);
      if (outcome === 'waiting') return new Response('{}', { status: 503 });
      const offered = await request.json() as { candidates: Array<{ transcriptId: string }> };
      shipping = true;
      return Response.json({ persisted: true, candidates: offered.candidates.map(candidate => ({ transcriptId: candidate.transcriptId, take: 'from', fromOffset: 0 })) });
    };
    let shipping = false;
    const open = fs.openSync;
    const reading = spyOn(fs, 'openSync').mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      if (shipping && String(args[0]) === history) throw new TypeError('fixture history read failed');
      return open(...args);
    }) as typeof fs.openSync);
    const deps = { fetch: deployment as typeof fetch, mycoHome: home, cwd: root, machineId: 'machine_person', ask: acceptsJoining, stdout: (line: string) => lines.push(line), stderr: (line: string) => lines.push(line) };
    try {
      const invitation = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' });
      expect(await login([`https://s/join#${invitation.key}`, '--no-agents'], deps)).toBe(true);
      expect(await runJoin(['--new', '--no-agents', '--no-worker'], deps)).not.toBeNull();
      expect(plans).toHaveLength(1);
      expect(readDeploymentMembership('https://s', home)).not.toBeNull();
      expect(readRegistryEntry(root, home)).not.toBeNull();
      expect(lines.join('\n')).toContain(outcome === 'waiting' ? 'Past sessions are still waiting' : 'Could not import past sessions (fixture history read failed)');
      expect(lines.join('\n')).toContain('`myco import` retries them');
    } finally {
      reading.mockRestore();
      restoreHome();
      rig.env.sqlite.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
