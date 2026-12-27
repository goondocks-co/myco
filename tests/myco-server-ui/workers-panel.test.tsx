/**
 * What an admin reads about the machines running Myco's work: a legacy worker's
 * agents and last check, and the one verdict a machine's page leads with. The
 * words never overstate what is known (a reported sign-in is not a tested
 * provider, and one machine's check is not a verdict on the queue).
 */
import { describe, expect, it } from 'bun:test';
import { taskWords } from '@goondocks/myco-shared/task-words';
import { machineVerdict } from '../../packages/myco-server/ui/src/features/admin/machine/words';
import { RETAINED_TASKS } from '../../packages/myco-server/src/core/task-catalogue';

const NOW = 1_800_000_000_000;

describe('the task names', () => {
  it('names every task the catalogue serves, each differently', () => {
    const words = RETAINED_TASKS.map((task) => taskWords(task).name);
    expect(words.filter((word) => word === 'A task')).toEqual([]);
    expect(new Set(words).size).toBe(RETAINED_TASKS.length);
    expect(taskWords('something-new').name).toBe('A task');
  });
});

describe('the verdict a machine page leads with', () => {
  const DAY = 86_400_000;
  const claim = (over: Record<string, unknown> = {}) => ({ standing: 'allowed' as const, lastCaptureAt: NOW - 60_000, firstSeenAt: NOW - 30 * DAY, stoppedBy: null, ...over });
  const runner = (over: Record<string, unknown> = {}) => ({ state: 'enabled' as const, display: 'Online' as const, busy: null, lastSeenAt: NOW, removedAt: null, createdAt: NOW - 10 * DAY,
    lastCompleted: { runId: 'r1', projectId: 'p', projectName: 'Myco', task: 'extract-curate', at: NOW - 2 * 3_600_000, status: 'completed' }, lastFailed: null, lastAttempted: null,
    readiness: { state: 'ready' as const, reason: '', observedAt: NOW }, offers: [], awaitingReplacement: false, ...over });

  it('says Working only while a runner holds a run, Online while one waits for work, and never Working for an idle one', () => {
    const busy = { runId: 'r2', projectId: 'p', projectName: 'Myco', task: 'title-summary', at: NOW - 60_000, status: 'running', leaseExpiresAt: NOW + 60_000 };
    expect(machineVerdict(claim(), [runner({ display: 'Busy', busy })], NOW)).toEqual({ label: 'Working', tone: 'ok', line: 'Titling and summarizing sessions for Myco, started 1 min ago.' });
    expect(machineVerdict(null, [runner()], NOW)).toEqual({ label: 'Online', tone: 'ok', line: 'Waiting for work. Last run: Learn from sessions · 2 h ago.' });
    expect(machineVerdict(claim(), [runner()], NOW).label).toBe('Capturing');
  });

  it('says Capturing for a machine that captured in the last day, and Quiet since its last capture after that', () => {
    expect(machineVerdict(claim(), [], NOW).label).toBe('Capturing');
    expect(machineVerdict(claim({ lastCaptureAt: NOW - 3 * DAY }), [], NOW).label).toMatch(/^Quiet since /);
  });

  it('never calls a machine quiet that signed in within the day and has yet to capture', () => {
    expect(machineVerdict(claim({ lastCaptureAt: null, firstSeenAt: NOW - 60_000 }), [], NOW).label).toBe('Signed in');
    expect(machineVerdict(claim({ lastCaptureAt: null, firstSeenAt: NOW - 3 * DAY }), [], NOW).label).toMatch(/^Quiet since /);
  });

  it('says Paused or Not ready, and when it last checked in, for a runner in contact that takes no work, never that it is quiet', () => {
    const seen = { lastSeenAt: NOW - 60_000 };
    expect(machineVerdict(null, [runner({ ...seen, state: 'paused', display: 'Paused' })], NOW)).toEqual({ label: 'Paused', tone: 'faint', line: 'Paused; it takes no new work. Last checked in 1 min ago.' });
    expect(machineVerdict(null, [runner({ ...seen, display: 'Not ready', readiness: { state: 'incompatible', reason: '', observedAt: NOW } })], NOW))
      .toEqual({ label: 'Not ready', tone: 'warn', line: 'Newer than this server; it takes no work until the server is updated. Last checked in 1 min ago.' });
  });

  it('says Offline for a runner not seen lately, from when it was last seen, never that it stopped', () => {
    const verdict = machineVerdict(null, [runner({ display: 'Offline', lastSeenAt: NOW - 14 * 60_000 })], NOW);
    expect(verdict).toEqual({ label: 'Offline', tone: 'faint', line: 'Not seen lately; last seen 14 min ago.' });
  });

  it('says Removed only when nothing on it may send or take work, and who stopped it when the server says', () => {
    expect(machineVerdict(claim({ standing: 'stopped', stoppedBy: 'mem_1' }), [], NOW, () => 'Ada').line).toBe('Stopped by Ada; it can’t send anything now.');
    expect(machineVerdict(null, [runner({ state: 'removed', display: 'Removed', removedAt: NOW - 2 * DAY })], NOW).label).toBe('Removed');
    expect(machineVerdict(claim({ standing: 'expired' }), [], NOW).label).toBe('Offline');
    // With its runners unread, one may still be at work on it.
    expect([null, claim({ standing: 'stopped' })].map((read) => machineVerdict(read, [], NOW, () => null, false).label)).toEqual(['Unknown', 'Unknown']);
  });
});
