import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MACHINE_SETTINGS_FEATURE, MACHINE_UPDATE_HEADER } from '@goondocks/myco-shared/member-protocol';
import { run as runMemberCli } from '@myco/cli/member.js';
import { checkInEverywhere, MACHINE_CHECK_IN_MS, runnerCheckIn } from '@myco/member/machine-check-in.js';
import { readDeploymentMembership, writeDeploymentMembership } from '@myco/member/registry.js';
import { effectiveUpdateChannel } from '@myco/upgrade/check-cache.js';
import { getPluginVersion } from '@myco/version.js';

const WEEK = 7 * 86_400_000, RENEWED = `mycomember_${'C'.repeat(43)}`, RENEWED_TWO = `mycomember_${'D'.repeat(43)}`;
const ONE = 'https://one.invalid', TWO = 'https://two.invalid';

describe('a machine where no agent works', () => {
  let home: string;
  let reports: { server: string; release: string; applied: string[] }[];
  /** What the server answers for this machine's updates; nobody chose anything until a test does. */
  let chosen: Record<string, { id: string; value: unknown; savedAt: number }>;
  let down: string | null;
  /** The sign-ins the server was asked with. */
  let tokens: string[];

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-check-in-')));
    reports = [];
    chosen = {};
    down = null;
    tokens = [];
  });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); process.exitCode = 0; });

  const signIn = (serverUrl: string, over = {}) => writeDeploymentMembership({ serverUrl, token: (serverUrl === ONE ? 'A' : 'B').repeat(43), machineId: 'm1', joinedAt: 1, updatedAt: 1, expiresAt: Date.now() + WEEK, refreshAfter: Date.now() + WEEK / 2, ...over }, { mycoHome: home });
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin === down) throw new Error('no route');
    if (url.pathname === '/tokens/refresh') {
      const at = Date.now();
      return Response.json({ refreshed: true, token: url.origin === ONE ? RENEWED : RENEWED_TWO, tokenId: `renewed-${url.host}`, expiresAt: at + WEEK, refreshAfter: at + WEEK / 2 });
    }
    tokens.push(new Headers(init?.headers).get('authorization')!);
    if (url.pathname !== '/members/settings') return Response.json({}, { status: 404 });
    const report = JSON.parse(new Headers(init?.headers).get(MACHINE_UPDATE_HEADER)!) as { release: string; requests: Record<string, { id: string }> };
    reports.push({ server: url.origin, release: report.release, applied: Object.values(report.requests).map((one) => one.id) });
    return Response.json({ machine: { leaves: {}, feature: MACHINE_SETTINGS_FEATURE, revision: `1-${'a'.repeat(64)}`, updateRequests: chosen, serverNow: Date.now() } });
  };

  it('tells every server it is signed in to which release it runs once it was updated, also while one is away', async () => {
    signIn(ONE);
    signIn(TWO);
    const refresh = () => runMemberCli(['provision', '--refresh'], { mycoHome: home, cwd: home, fetch, agents: () => [], stdout: () => {}, stderr: () => {} });
    await refresh();
    expect(reports.map(({ server, release }) => [server, release]).sort()).toEqual([[ONE, getPluginVersion()], [TWO, getPluginVersion()]]);
    down = ONE;
    reports = [];
    await refresh();
    expect(reports.map(({ server }) => server)).toEqual([TWO]);
  });

  it('renews every sign-in that is due before it asks', async () => {
    for (const server of [ONE, TWO]) signIn(server, { refreshAfter: Date.now() - 1 });
    await checkInEverywhere(home, { fetch });
    expect([...new Set(tokens)].sort()).toEqual([`Bearer ${RENEWED}`, `Bearer ${RENEWED_TWO}`]);
  });

  it('takes a release channel chosen on the dashboard at its runner’s next check-in, and says so', async () => {
    signIn(ONE);
    let now = Date.now();
    const checkIn = runnerCheckIn(ONE, home, { fetch, now: () => now });
    await checkIn();
    expect(reports).toHaveLength(1);
    const id = crypto.randomUUID();
    chosen = { 'update.channel': { id, value: 'beta', savedAt: now } };
    now += MACHINE_CHECK_IN_MS - 1;
    await checkIn();
    expect(reports).toHaveLength(1);
    expect(effectiveUpdateChannel(home)).not.toBe('beta');
    now += 1;
    await checkIn();
    expect(effectiveUpdateChannel(home)).toBe('beta');
    expect(reports.at(-1)!.applied).toEqual([id]);
  });

  it('renews its sign-in when that is due, so a machine that only runs jobs stays signed in', async () => {
    signIn(ONE, { refreshAfter: Date.now() - 1, expiresAt: Date.now() + WEEK / 4 });
    const checkIn = runnerCheckIn(ONE, home, { fetch });
    await checkIn();
    expect(tokens).toEqual([`Bearer ${RENEWED}`]);
    expect(readDeploymentMembership(ONE, home)).toMatchObject({ token: RENEWED });
  });

  it('says nothing for a login that is over, or where nobody is signed in', async () => {
    await runnerCheckIn(ONE, home, { fetch })();
    signIn(ONE, { refreshTerminal: true, expiresAt: 5 });
    await runnerCheckIn(ONE, home, { fetch })();
    expect(reports).toEqual([]);
  });
});
