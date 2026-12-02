import { expect, test } from 'bun:test';
import { PARSER_VERSION } from '@myco-server-worker/constants.js';
import { requestReread } from '@myco-server-worker/db/documents/reread.js';
import { recordRestoreJob } from '@myco-server-worker/db/recovery/restore-jobs.js';
import { sessionPacks } from '@myco-server-worker/db/sessions/session-packs.js';
import { tombstoneSession } from '@myco-server-worker/core/tombstones.js';
import { one } from './helpers/document-publication.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { claimAt, received, session, sessionPackFixture } from './helpers/session-pack.js';

type Fixture = Awaited<ReturnType<typeof sessionPackFixture>>;
const cases: readonly [keyof Fixture['observed'], string, (fixture: Fixture) => Promise<unknown>][] = [
  ['e2', 'document held for restore', ({ db }) => db.prepare("UPDATE session_documents SET restore_hold='restore'").run()],
  ['e4', 'terminal queue item', ({ db, key }) => db.prepare(`INSERT INTO publish_queue(project_id,session_id,rank,created_at,event_id,failure)
    VALUES(?,?,0,0,'terminal','event_refused')`).bind(key.project_id, session).run()],
  ['e5', 'publisher armed', ({ db }) => db.prepare('UPDATE session_documents SET due_at=0').run()],
  ['e6', 'summary rollup due', ({ db }) => db.prepare("UPDATE session_documents SET rollup_after='turn'").run()],
  ['e7', 'frontier on an old parser', ({ db }) => db.prepare('UPDATE transcript_publication SET parser_version=?').bind(PARSER_VERSION - 1).run()],
  ['e8', 'Deployment reread running', ({ db }) => requestReread(db, { agent: 'claude-code' }, 'owner', claimAt)],
  ['e9', 'session tombstoned', ({ env, key }) => tombstoneSession(env, { projectId: key.project_id }, session, 'owner', claimAt)],
  ['e10', 'Deployment restore running', ({ db }) => recordRestoreJob(db, { id: 'restore', source: { upload: { key: 'artifact', size: 1 } },
    sha256: 'digest', requestedBy: 'owner', adoptLineage: false, cursor: '{}', rowsTotal: 1, outcome: '{}', now: claimAt })],
  ['e11', 'transition beyond hot', ({ db, key }) => db.prepare(`INSERT INTO session_temperature(project_id,session_id,temperature,revision,changed_at)
    VALUES(?,?,'cold',1,0)`).bind(key.project_id, session).run()],
];

for (const [fact, label, breakFact] of cases) {
  test(`claim refuses ${fact.toUpperCase()} ${label}, even after an eligible observation`, async () => {
    const { sqlite, serverEnv } = sqliteEnv();
    try {
      const fixture = await sessionPackFixture(serverEnv.db, 'proj_1');
      expect(fixture.observed[fact]).toBe(1);
      await breakFact(fixture);
      const [current] = await sessionPacks.eligibility(fixture.db, [fixture.key], received);
      expect(current?.[fact]).toBe(0);
      expect(await fixture.claim()).toMatchObject({ status: 'refused', code: 'session_pack_ineligible' });
      expect(await one(fixture.db, 'SELECT pack_id FROM session_packs')).toBeNull();
    } finally { sqlite.close(); }
  });
}
