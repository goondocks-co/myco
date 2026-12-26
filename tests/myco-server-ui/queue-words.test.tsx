import { describe, expect, it } from 'bun:test';
import { queuedWords, startedByChip, startedByWords } from '../../packages/myco-server/ui/src/features/work/words';
import {
  HELD_BY_WORDS,
  CAPABILITY_HOLDS,
  credentialUnavailable,
  holdSentence,
  invalidTaskTier,
  noModelForTier,
  profileUnsupported,
} from '@goondocks/myco-shared/run-holds';
import { interruptionWords, stoppedWords } from '@goondocks/myco-shared/run-control';
import { HARNESS_NAMES, PROFILE_HARNESSES, REASONING_TIERS } from '@goondocks/myco-shared/execution-profile';
import { MECHANISM_WORDS } from '../helpers/reader-vocabulary';

/** Every holder the server can name: the limits and waits, and each profile hold for every agent this build knows, and one it does not. */
const EVERY_HOLDER: readonly string[] = [
  ...Object.keys(HELD_BY_WORDS), ...CAPABILITY_HOLDS, invalidTaskTier('extract-curate'),
  ...[...Object.keys(PROFILE_HARNESSES), ...Object.keys(HARNESS_NAMES), 'some-new-agent'].flatMap((harness) => [
    profileUnsupported(harness), credentialUnavailable(harness), ...REASONING_TIERS.map((tier) => noModelForTier(harness, tier)),
  ]),
];
/** An agent's id as a reader would meet it: the lowercase id itself, never its name. */
const RAW_ID = new RegExp(`(?<![\\w’'-])(?:${[...Object.keys(PROFILE_HARNESSES), ...Object.keys(HARNESS_NAMES), 'some-new-agent'].map((id) => id.replace(/[-]/g, '\\-')).join('|')})(?![\\w-])`);

const NOW = 1_800_000_000_000;

describe('a queued run in the reader\'s words', () => {
  const quiet = { waitingSince: null };
  it('names how much of its task waits, what holds it and for how long', () => {
    expect(queuedWords({ ...quiet, waitReason: 'concurrent_runs', taskQueued: 1 }, NOW)).toBe('Next in this task’s queue. Waiting for a free slot: this server is already running as many tasks at once as it allows.');
    expect(queuedWords({ ...quiet, waitReason: 'task_runs_per_hour', taskQueued: 3 }, NOW)).toBe('3 of this task waiting. Waiting until this task’s hourly limit allows another run.');
    expect(queuedWords({ waitReason: 'fleet', taskQueued: 2, waitingSince: NOW - 5 * 60_000 }, NOW)).toMatch(/^2 of this task waiting\. Waiting for a free machine: every machine that runs tasks is busy\. Waiting since (yesterday )?\d{2}:\d{2}\.$/);
  });

  it('says what keeps the machines from it where nothing else holds it, and keeps another hold’s own sentence', () => {
    const fleetWait = { reason: 'server_behind', observedAt: NOW } as const;
    expect(queuedWords({ ...quiet, waitReason: 'worker', taskQueued: 1, fleetWait }, NOW)).toBe('Next in this task’s queue. The runner that could take this work is newer than this server. Run myco server update on the machine that manages the server.');
    expect(queuedWords({ ...quiet, waitReason: 'budget', taskQueued: 1, fleetWait }, NOW)).toBe(`Next in this task’s queue. ${HELD_BY_WORDS.budget}`);
  });

  it('says a run Myco started by itself was started by Myco, never by a member', () => {
    const unnamed = () => null;
    expect([startedByWords('deployment', unnamed), startedByChip('deployment', unnamed), startedByWords('mem_gone', unnamed)]).toEqual(['By Myco', null, 'By a member']);
  });

  it('says first that a server update stopped it', () => {
    expect(queuedWords({ ...quiet, waitReason: 'worker', taskQueued: 1, stoppedNote: stoppedWords('server', 'queued') }, NOW)).toStartWith('Stopped for a server update. The work starts again by itself. Next in');
    // An ended run's record can't tell whether another took its work up, so it promises nothing.
    expect(stoppedWords('server', 'skipped')).toBe('Stopped for a server update.');
    expect(['run_interrupted', 'execution_abandoned', 'run_stopped_for_update', 'run_stopped_for_machine_update'].map((code) => interruptionWords(code, null, 'skipped'))).toEqual([
      'The work was interrupted.', 'The title was interrupted before a result was recorded.', 'Stopped for a server update.', 'Stopped to update the machine it ran on.']);
  });

  it('invents no count or age it wasn\'t given', () => {
    expect(queuedWords({ ...quiet, waitReason: 'queue_building', taskQueued: null }, NOW)).toBe('Waiting for the work queue to be ready.');
    expect(queuedWords({ ...quiet, waitReason: null, taskQueued: null }, NOW)).toBe('Waiting for a machine to pick it up.');
  });

  it('words every holder the server can name, in the server\'s own words', () => {
    for (const [holder, words] of Object.entries(HELD_BY_WORDS)) {
      expect(queuedWords({ ...quiet, waitReason: holder, taskQueued: 1 }, NOW)).toBe(`Next in this task’s queue. ${words}`);
    }
  });

  it('says every hold as one whole sentence in the reader\'s words, naming an agent by its name and never by its id', () => {
    expect(EVERY_HOLDER.length).toBeGreaterThan(20);
    for (const holder of EVERY_HOLDER) {
      const sentence = holdSentence(holder);
      expect({ holder, sentence: typeof sentence }).toEqual({ holder, sentence: 'string' });
      const said = sentence!;
      expect({ holder, said, whole: /^[A-Z].*\.$/.test(said) }).toEqual({ holder, said, whole: true });
      expect({ holder, said, rawId: RAW_ID.exec(said)?.[0] ?? null }).toEqual({ holder, said, rawId: null });
      expect({ holder, said, mechanism: /\b(?:workers?|claim(?:s|ed)?|execution profile)\b/i.exec(said)?.[0] ?? MECHANISM_WORDS.exec(said)?.[0] ?? null }).toEqual({ holder, said, mechanism: null });
      expect({ holder, said, stutter: /\bwaiting\b[^.]*\bwaiting\b/i.test(said) }).toEqual({ holder, said, stutter: false });
    }
  });

});
