/**
 * What a person types, and what comes back.
 *
 * Two properties beyond the flags. The verb RETURNS its outcome and never
 * stamps the process it runs in, so it can be called twice in one process and
 * the dispatcher stays the one thing that knows an invocation is the whole
 * purpose. And `--dry-run` reports without writing, which is the only way to
 * ask "what would this bring?" of a machine whose archive you have not seen.
 */
import { describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { harnessHistory, withHarnessHome } from '../member/helpers/history-fakes.js';
import { run as login } from '@myco/cli/login.js';
import { runJoin } from '@myco/cli/member.js';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { readDeploymentMembership, readRegistryEntry } from '@myco/member/registry.js';
import { unjoinedRig } from '../member/helpers/server.js';
import { reportLines, run } from '@myco/cli/import.js';
import type { ImportReport } from '@myco/member/import.js';
import { SKIP_REASONS } from '@myco-server-worker/api/import.js';

const report = (over: Partial<ImportReport> = {}): ImportReport => ({
  projects: [{
    projectId: 'proj_1', root: '/w/repo',
    agents: [{ agent: 'claude-code', found: 7, imported: 3, vanished: 0, trimmed: 0, skipped: { held: 4 } }],
  }],
  unbound: 0, unattributable: 0, active: 0, dropped: 0, excluded: 0, unboundDirectories: {}, ...over,
});

describe('the import verb', () => {

  it('returns its outcome and leaves the exit status to the dispatcher', async () => {
    const before = process.exitCode;
    const lines: string[] = [];
    const ok = await run(['--help'], { stdout: (l) => lines.push(l) });
    expect({ ok, exitCode: process.exitCode }).toEqual({ ok: true, exitCode: before });
    expect(lines.join('\n')).toContain('myco import');

    const errors: string[] = [];
    const bad = await run(['--days', 'soon'], { stderr: (l) => errors.push(l) });
    // False, and still nothing stamped on the process.
    expect({ bad, exitCode: process.exitCode }).toEqual({ bad: false, exitCode: before });
    expect(errors[0]).toContain('--days needs a whole number');

    // A mistyped --dry-run must not import, and what followed it is not repeated.
    const mistyped = await run(['--dry-rnu', 'a-private-value'], { stdout: (l) => errors.push(l), stderr: (l) => errors.push(l) });
    expect(mistyped).toBe(false);
    expect(errors.at(-1)).toContain('--dry-rnu');
    expect(errors.join('\n')).not.toContain('a-private-value');
  });

  it('reports found and imported per agent, which is what makes a small store visible', () => {
    expect(reportLines(report(), false)).toEqual([
      'proj_1 (/w/repo)',
      '  claude-code: 7 found, 3 imported (4 already here)',
    ]);
    expect(reportLines(report(), true)[1]).toContain('would import');
    expect(reportLines({ projects: [], unbound: 0, unattributable: 0, active: 0, dropped: 0, excluded: 0, unboundDirectories: {} }, false)).toEqual(['Nothing to import.']);
  });

  it('names what it left alone rather than passing over it in silence', () => {
    const lines = reportLines(report({ unattributable: 2, unbound: 3, narrowed: ['proj_2'] }), false);
    expect(lines.some((l) => l.includes('2 transcripts name no project'))).toBe(true);
    expect(lines.some((l) => l.includes('3 transcripts belong to projects this Deployment does not hold'))).toBe(true);
    expect(lines.some((l) => l.includes('Skipped by --project: proj_2'))).toBe(true);
  });

  it('says which transcripts it left to the agent still writing them', () => {
    const lines = reportLines(report({ active: 2 }), false);
    expect(lines.some((l) => l.includes('2 transcripts are still being written and were left to the agent writing them'))).toBe(true);
  });

  it('says when the offer limit cut the tail, so a partial import does not read as a complete one', () => {
    const trimmed = report({ projects: [{ projectId: 'proj_1', root: '/w/repo',
      agents: [{ agent: 'claude-code', found: 1573, imported: 1000, vanished: 0, trimmed: 573, skipped: {} }] }] });
    expect(reportLines(trimmed, false)[1]).toBe('  claude-code: 1573 found, 1000 imported (573 past the offer limit)');
  });

  it('tells a person what happened to their history, never the name of the rule that fired', () => {
    // Enumerated from the Deployment's own list, so a reason added there is
    // covered here without an edit — and a reason added there with no words
    // fails this rather than reaching a screen as jargon.
    const reasons: readonly string[] = SKIP_REASONS;
    const skipped = Object.fromEntries(reasons.map((r) => [r, 1]));
    const lines = reportLines(report({ projects: [{ projectId: 'proj_1', root: '/w/repo',
      agents: [{ agent: 'claude-code', found: 9, imported: 2, vanished: 0, trimmed: 0, skipped }] }] }), false).join('\n');
    for (const reason of reasons) {
      expect({ reason, leaked: new RegExp(`\\b${reason}\\b`).test(lines) }).toEqual({ reason, leaked: false });
    }
    // And it still says how many, per reason: plain words, not fewer facts.
    expect(lines).toContain('1 already here under another name');

    for (const stop of ['parked', 'unauthorized', 'route_missing', 'protocol', 'retry']) {
      const stopped = reportLines(report({ projects: [{ projectId: 'proj_1', root: '/w/repo', agents: [], endedBy: stop }] }), false).join('\n');
      expect({ stop, leaked: new RegExp(`\\b${stop}\\b`).test(stopped) }).toEqual({ stop, leaked: false });
      expect(stopped).toContain('stoppedBy: ');
    }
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
    const deps = { fetch: deployment as typeof fetch, mycoHome: home, cwd: root, machineId: 'machine_person', stdout: (line: string) => lines.push(line), stderr: (line: string) => lines.push(line) };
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

describe('import stopping details', () => {
  it('prints stoppedBy even when no project could be started', () => {
    const lines = reportLines(report({ projects: [], refused: 'no Deployment membership on this machine' }), false);
    expect(lines[0]).toContain('1 import refused');
    expect(lines[1]).toContain('stoppedBy:');
    expect(lines[1]).toContain('run the same command again');
  });
  it('prints the retry stop reason and its remedy rather than just its transport class', () => {
    const lines = reportLines(report({ projects: [{ projectId: 'proj_1', root: '/w/repo', agents: [], endedBy: 'retry' }], stoppedBy: 'HTTP 500; ask the operator to check its health, then run the command again' }), false);
    expect(lines).toContain('stoppedBy: HTTP 500; ask the operator to check its health, then run the command again');
  });
});
