/**
 * One row of title work per session and mode: what makes a session owed a title, when it becomes ready, how the
 * counters follow, and that what a pass reads does not grow with the sessions a Deployment holds.
 */
import { describe, expect, it } from 'bun:test';
import {
  takeTitleCandidates,
  takeTitleRequests,
  titleWorkOwed,
} from '@myco-server-worker/db/sessions/title-work.js';
import { runningEnv } from './helpers/running-env.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const window = (now = NOW, imported = true) => ({ now, idleBefore: now - 2 * HOUR, freshAfter: now - DAY, imported });

function rig() {
  const e = runningEnv();
  const session = (id: string, over: { endedAt?: number | null; lastReceivedAt?: number; title?: string; titledAt?: number; prompts?: number; imported?: boolean; transcript?: boolean; requested?: number } = {}) => {
    const endedAt = over.endedAt === undefined ? NOW - 1000 : over.endedAt;
    const last = over.lastReceivedAt ?? endedAt ?? NOW - 1000;
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, started_at, ended_at, title, titled_at, titling_requested_at)
      VALUES ('proj_1', ?, 'm1', 'tok_1', ?, ?, 'claude-code', ?, ?, ?, ?, ?)`, [id, last - 10_000, last, last - 10_000, endedAt, over.title ?? null, over.titledAt ?? null, over.requested ?? null]);
    e.sqlite.run(`INSERT INTO session_documents (project_id, session_id, state, generation, user_prompts, updated_at) VALUES ('proj_1', ?, 'live', 1, ?, 1)`, [id, over.prompts ?? 1]);
    if (over.transcript !== false) {
      e.sqlite.run(`INSERT INTO transcripts (project_id, transcript_id, session_id, machine_id, size, parsed_offset, first_received_at, last_received_at, token_id, imported_at)
        VALUES ('proj_1', ?, ?, 'm1', 100, 100, ?, ?, 'tok_1', ?)`, [`tx_${id}`, id, last, last, over.imported === false ? null : last]);
      e.sqlite.run(`INSERT INTO transcript_publication (project_id, transcript_id, generation, session_id, published_offset, record_scheme, parser_version, updated_at)
        VALUES ('proj_1', ?, 1, ?, 100, 'source-record-v1', 1, 1)`, [`tx_${id}`, id]);
    }
  };
  const row = (id: string, mode = 'claim') => e.sqlite.query(`SELECT ready, waits, cohort FROM session_title_work WHERE session_id = ? AND mode = ?`).get(id, mode) as { ready: number; waits: string; cohort: string } | null;
  return { ...e, session, row };
}

const ready = (candidates: { sessionId: string }[]) => candidates.map((candidate) => candidate.sessionId);

describe('a session\'s title work', () => {
  it('leaves an archived Project\'s sessions out of every pass and count, and takes them again once it is brought back', async () => {
    const r = rig();
    r.session('ready', { imported: false });
    r.session('asked', { imported: false, requested: NOW - 1000, endedAt: NOW - 40_000 });
    r.session('refresh', { imported: false, title: 'Standing', titledAt: NOW - DAY, prompts: 2, endedAt: NOW - 60_000 });
    r.sqlite.run(`UPDATE session_documents SET title_tracking = 1, open_turn_key = 'turn_2' WHERE session_id = 'refresh'`);
    const taken = async (at: number) => {
      const { freshClaims, freshRefreshes, backlogClaims } = await takeTitleCandidates(r.serverEnv.db, window(at), 10);
      return [...ready([...freshClaims, ...freshRefreshes, ...backlogClaims]), ...ready(await takeTitleRequests(r.serverEnv.db, window(at), 10))];
    };
    const before = await taken(NOW);
    expect(before.toSorted()).toEqual(['asked', 'ready', 'refresh']);
    r.sqlite.run(`UPDATE projects SET archived_at = ? WHERE project_id = 'proj_1'`, [NOW]);
    r.session('while-archived', { imported: false });
    for (const at of [NOW, NOW + DAY]) expect(await taken(at)).toEqual([]);
    expect(await titleWorkOwed(r.serverEnv.db)).toEqual({ building: false, live: 0, imported: 0 });
    r.sqlite.run(`UPDATE projects SET archived_at = NULL WHERE project_id = 'proj_1'`);
    expect((await taken(NOW + 1)).sort()).toEqual([...before, 'while-archived'].sort());
  });
});
