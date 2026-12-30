import { setAsideSessions } from '../../../db/documents/set-aside.js';
import { stoppedTranscripts } from '../../../ingest/parse.js';
import type { Declared } from '../contract.js';

/** How far back a transcript read may lie and still name its session for records it set aside. */
export const SET_ASIDE_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

/** Sessions on their way from people's agents to the pages that show them. */
export const CAPTURE_SIGNALS: Declared<'transcripts_stopped' | 'records_set_aside' | 'harness_needs_repair' | 'harness_capture_silent'> = {
  /** The current parser stopped on a fault. A later release reads them; nothing a person does here changes it. */
  transcripts_stopped: {
    about: ['projectId'],
    check: async ({ env }) => (await stoppedTranscripts(env.db)).map(({ projectId, transcripts, latestAt, reasons, latestDiagnostic }) =>
      ({ projectId, transcripts, latestAt, reasons, ...(latestDiagnostic === undefined ? {} : { latestDiagnostic }) })),
    // One session that ended in the middle of a record lost that record alone.
    affects: 'sessions', tone: ({ transcripts, latestDiagnostic }) => transcripts === 1 && latestDiagnostic?.subreason === 'incomplete_tail' ? 'info' : 'warn',
  },
  records_set_aside: {
    about: [],
    async check({ env, now }) {
      const held = await setAsideSessions(env.db, now - SET_ASIDE_LOOKBACK_MS);
      return held.sessions === 0 ? [] : [held];
    },
    affects: 'sessions', tone: 'info',
  },
  harness_needs_repair: {
    about: ['machineId', 'harness'], keeps: ['memberId', 'machineName', 'state', 'since'],
    check: async ({ harnesses }) => (await harnesses()).needsRepair,
    affects: 'sessions', tone: 'bad',
    whose: ({ memberId }) => memberId,
    step: 'repair_harness',
    leave: { worse: ({ state, since }, was) => state !== was.state || since > was.since! },
  },
  harness_capture_silent: {
    about: ['machineId', 'harness'], keeps: ['memberId', 'machineName', 'lastCapturedAt'],
    check: async ({ harnesses }) => (await harnesses()).captureSilent,
    affects: 'sessions', tone: 'warn',
    whose: ({ memberId }) => memberId,
    step: 'check_hooks',
    // It captured again since, and then stopped again.
    leave: { worse: ({ lastCapturedAt }, was) => lastCapturedAt > was.lastCapturedAt! },
  },
};
