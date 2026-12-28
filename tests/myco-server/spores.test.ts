/**
 * Spores server-side: no write or read crosses a Project or a grant, a status changes together with its event, and a
 * consolidation moves every source or none.
 */
import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { seededSqlite } from './helpers/d1.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { listSporePage, type ListSporesOptions, type SporeInsert } from '@myco-server-worker/core/spores.js';
import { consolidateSpores, resolveSpore } from '@myco-server-worker/db/spores/lifecycle.js';
import { listSupersededSporeIds, listSupersedingSporeIds } from '@myco-server-worker/db/spores/edges.js';
import { getSpore, insertSpore } from '@myco-server-worker/db/spores/records.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import type { ProjectKey } from '@myco-server-worker/read/scope.js';

const SCOPE: ProjectKey = { projectId: 'proj_one' };
const OTHER: ProjectKey = { projectId: 'proj_two' };
const AGENT = 'agent_1';
const NOW = 1_700_000_000_000;
/** The ids one page of the list holds. */
const listed = async (db: RelationalStore, scope: ProjectKey, o: ListSporesOptions = {}) => (await listSporePage(db, scope, o))!.rows.map((s) => s.id);
/** An edit as a writer of a spore's body makes one: the body changes and the revision moves. */
const edit = (db: RelationalStore, id: string, content: string) => db.prepare(`UPDATE spores SET content = ?, revision = revision + 1, updated_at = ?
  WHERE project_id = ? AND id = ? AND content <> ?`).bind(content, NOW, SCOPE.projectId, id, content).run();

function seededStore(): { db: RelationalStore; sqlite: Database } {
  const sqlite = seededSqlite();
  for (const p of [SCOPE.projectId, OTHER.projectId]) {
    sqlite.query(`INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)`).run(p, p, NOW);
  }
  sqlite.query(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES (?, 'a', 'built-in', 1, ?)`).run(AGENT, NOW);
  return { db: sqliteRelationalStore(sqlite), sqlite };
}

const spore = (id: string, over: Partial<SporeInsert> = {}): SporeInsert => ({
  id, agentId: AGENT, sessionId: null, observationType: 'gotcha',
  content: `content of ${id}`, context: null, filePath: null, tags: null,
  contentHash: null, properties: null, author: null, createdAt: NOW, ...over,
});

const store = seededStore;

describe('spores', () => {
  it('keeps spores within their Project', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('sp1'));
    expect(await getSpore(db, SCOPE, 'sp1')).not.toBeNull();
    expect(await getSpore(db, OTHER, 'sp1')).toBeNull();
    expect(await listed(db, OTHER)).toEqual([]);
  });
});

describe('resolution', () => {
  /** A store holding every spore these resolutions name as a successor: lifecycle writes refuse a successor that is not active. */
  const store = () => {
    const held = seededStore();
    for (const id of ['sp2', 'first', 'second', 'new']) {
      held.sqlite.query(`INSERT INTO spores (project_id, id, agent_id, content, observation_type, created_at) VALUES (?, ?, ?, 'successor', 'gotcha', ?)`).run(SCOPE.projectId, id, AGENT, NOW);
    }
    return held;
  };
  const event = (id: string, sporeId: string, over: Record<string, unknown> = {}) => ({
    id, agentId: AGENT, sporeId, action: 'supersede' as const,
    newSporeId: 'sp2', reason: null, sessionId: null, author: null, createdAt: NOW, ...over,
  });

  it('writes neither half for a spore outside the scope', async () => {
    const { db, sqlite } = store();
    await insertSpore(db, SCOPE, spore('sp1'));
    expect(await resolveSpore(db, OTHER, { status: 'superseded', event: event('re1', 'sp1'), now: NOW + 1 })).toBe(false);
    expect((await getSpore(db, SCOPE, 'sp1'))?.status).toBe('active');
    expect((sqlite.query(`SELECT COUNT(*) c FROM resolution_events`).get() as { c: number }).c).toBe(0);
  });

  it('status guard refuses a terminal source even with its current revision', async () => {
    const { db, sqlite } = store();
    try {
      await insertSpore(db, SCOPE, spore('sp1'));
      for (const text of ['one', 'two', 'three']) await edit(db, 'sp1', text);
      expect((await getSpore(db, SCOPE, 'sp1'))?.revision).toBe(3);
      await resolveSpore(db, SCOPE, { status: 'superseded', event: event('re1', 'sp1'), now: NOW, expect: { revision: 3 } });
      expect(await resolveSpore(db, SCOPE, { status: 'obsolete', event: { ...event('re2', 'sp1'), action: 'obsolete' }, now: NOW, expect: { revision: 4 } }))
        .toEqual({ error: 'stale', status: 'superseded', revision: 4, reason: 'source is superseded at revision 4; expected active at revision 4' });
      expect(sqlite.query('SELECT id FROM resolution_events').all()).toEqual([{ id: 're1' }]);
    } finally { sqlite.close(); }
  });

  it('revision guard refuses an active source edited since the read', async () => {
    const { db, sqlite } = store();
    try {
      await insertSpore(db, SCOPE, spore('sp1'));
      for (const text of ['one', 'two', 'three']) await edit(db, 'sp1', text);
      const read = (await getSpore(db, SCOPE, 'sp1'))!;
      await edit(db, 'sp1', 'four');
      expect(await resolveSpore(db, SCOPE, { status: 'superseded', event: event('stale-revision', 'sp1'), now: NOW, expect: { revision: read.revision } }))
        .toEqual({ error: 'stale', status: 'active', revision: 4, reason: 'source is active at revision 4; expected active at revision 3' });
      expect(sqlite.query('SELECT id FROM resolution_events').all()).toEqual([]);
      expect((await getSpore(db, SCOPE, 'sp1'))?.revision).toBe(4);
    } finally { sqlite.close(); }
  });

  it('consolidation moves every source or none, and names the first source that changed since it was read', async () => {
    const { db, sqlite } = store();
    try {
      for (const id of ['a', 'b', 'c']) await insertSpore(db, SCOPE, spore(id));
      await edit(db, 'b', 'edited');
      const sources = [{ id: 'a', revision: 0 }, { id: 'b', revision: 0 }, { id: 'c', revision: 0 }];
      const event = { agentId: AGENT, reason: null, sessionId: null, author: null, createdAt: NOW };
      expect(await consolidateSpores(db, SCOPE, { wisdom: spore('wisdom'), sources: sources, event: event, now: NOW }))
        .toEqual({ wisdom: null, consolidated: 0, stale: { id: 'b', status: 'active', revision: 1, expected: 0 } });
      expect({ wisdom: await getSpore(db, SCOPE, 'wisdom'), events: sqlite.query('SELECT id FROM resolution_events').all(),
        statuses: ['a', 'b', 'c'].map(id => sqlite.query('SELECT status, revision FROM spores WHERE id = ?').get(id)) })
        .toEqual({ wisdom: null, events: [], statuses: [{ status: 'active', revision: 0 }, { status: 'active', revision: 1 }, { status: 'active', revision: 0 }] });
      const merged = await consolidateSpores(db, SCOPE, { wisdom: spore('wisdom'), sources: [{ id: 'a', revision: 0 }, { id: 'b', revision: 1 }, { id: 'c', revision: 0 }], event: event, now: NOW });
      expect({ id: merged.wisdom?.id, consolidated: merged.consolidated }).toEqual({ id: 'wisdom', consolidated: 3 });
    } finally { sqlite.close(); }
  });

  it('names no predecessor or successor from another Project, and none for a retirement that replaced nothing', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('old'));
    await insertSpore(db, SCOPE, spore('new'));
    await resolveSpore(db, SCOPE, { status: 'superseded', event: event('re1', 'old', { newSporeId: 'new' }), now: NOW });
    expect(await listSupersededSporeIds(db, OTHER, 'new')).toEqual([]);
    expect(await listSupersedingSporeIds(db, OTHER, 'old')).toEqual([]);
    await insertSpore(db, SCOPE, spore('gone'));
    await resolveSpore(db, SCOPE, { status: 'obsolete', event: event('re2', 'gone', { action: 'obsolete', newSporeId: null }), now: NOW });
    expect(await listSupersededSporeIds(db, SCOPE, 'gone')).toEqual([]);
  });
});

/**
 * The consolidation path, executed rather than asserted.
 *
 * Its `resolution_events` INSERT carries a literal in the `action` position, so
 * its placeholder count and its column count differ by one and a miscount is
 * invisible to `tsc`. It is also the one write an External Agent grant never
 * reaches, so nothing else in the suite executes it with the columns two lanes
 * added. Reading the stored rows back is what makes those columns safe to add
 * from a hunk neither lane can verify by reading.
 */
describe('a lifecycle write, decided inside its commit', () => {
  const seeded = () => {
    const held = store();
    for (const id of ['source', 'keeper']) {
      held.sqlite.query(`INSERT INTO spores (project_id, id, agent_id, content, observation_type, created_at) VALUES (?, ?, ?, 'body', 'gotcha', ?)`).run(SCOPE.projectId, id, AGENT, NOW);
    }
    return held;
  };
  const event = (id: string, newSporeId: string | null, sporeId = 'source') => ({
    id, agentId: AGENT, sporeId, action: 'supersede' as const, newSporeId, reason: null, sessionId: null, author: null, createdAt: NOW,
  });

  it('refuses a successor that is absent, the source itself or no longer active, and moves nothing', async () => {
    const { db, sqlite } = seeded();
    try {
      expect(await resolveSpore(db, SCOPE, { status: 'superseded', event: event('e1', 'ghost'), now: NOW })).toEqual({ error: 'successor', state: 'missing' });
      expect(await resolveSpore(db, SCOPE, { status: 'superseded', event: event('e2', 'source'), now: NOW })).toEqual({ error: 'successor', state: 'self' });
      expect(await resolveSpore(db, SCOPE, { status: 'superseded', event: event('e3', 'keeper', 'keeper'), now: NOW })).toEqual({ error: 'successor', state: 'self' });
      await resolveSpore(db, SCOPE, { status: 'obsolete', event: { ...event('e4', null, 'keeper'), action: 'obsolete' }, now: NOW });
      expect(await resolveSpore(db, SCOPE, { status: 'superseded', event: event('e5', 'keeper'), now: NOW })).toEqual({ error: 'successor', state: 'obsolete' });
      expect(sqlite.query("SELECT status, revision FROM spores WHERE id = 'source'").get()).toEqual({ status: 'active', revision: 0 });
      expect(sqlite.query("SELECT id FROM resolution_events WHERE id <> 'e4'").all()).toEqual([]);
    } finally { sqlite.close(); }
  });

  it('answers a replayed event id as a duplicate without moving the revision again', async () => {
    const { db, sqlite } = seeded();
    try {
      expect(await resolveSpore(db, SCOPE, { status: 'superseded', event: event('re', 'keeper'), now: NOW })).toBe(true);
      expect(await resolveSpore(db, SCOPE, { status: 'superseded', event: event('re', 'keeper'), now: NOW + 1, expect: { status: 'superseded' } })).toBe('duplicate');
      expect(sqlite.query("SELECT status, revision FROM spores WHERE id = 'source'").get()).toEqual({ status: 'superseded', revision: 1 });
      expect(sqlite.query('SELECT COUNT(*) AS n FROM resolution_events').get()).toEqual({ n: 1 });
    } finally { sqlite.close(); }
  });

  it('keeps every source and writes no wisdom when any write of a consolidation fails midway', async () => {
    const { db, sqlite } = seeded();
    try {
      const sources = [{ id: 'source', revision: 0 }, { id: 'keeper', revision: 0 }];
      await expect(consolidateSpores(db, SCOPE, { wisdom: spore('wisdom'), sources, event: { agentId: 'no-such-agent', reason: null, sessionId: null, author: null, createdAt: NOW }, now: NOW })).rejects.toThrow();
      expect(sqlite.query("SELECT status, revision FROM spores WHERE id IN ('source', 'keeper') ORDER BY id").all()).toEqual([{ status: 'active', revision: 0 }, { status: 'active', revision: 0 }]);
      expect(sqlite.query("SELECT id FROM spores WHERE id = 'wisdom'").all()).toEqual([]);
      expect(sqlite.query('SELECT id FROM resolution_events').all()).toEqual([]);
    } finally { sqlite.close(); }
  });

  it('treats another writer\'s successor as absent for a grant, and moves nothing', async () => {
    const { db, sqlite } = seeded();
    try {
      sqlite.query("UPDATE spores SET author = 'grant-b' WHERE id = 'source'").run();
      sqlite.query("UPDATE spores SET author = 'grant-a' WHERE id = 'keeper'").run();
      expect(await resolveSpore(db, SCOPE, { status: 'superseded', event: event('g1', 'keeper'), now: NOW, authority: { kind: 'grant', grantId: 'grant-b' } })).toEqual({ error: 'successor', state: 'missing' });
      expect(sqlite.query("SELECT status FROM spores WHERE id = 'source'").get()).toEqual({ status: 'active' });
      expect((sqlite.query('SELECT COUNT(*) c FROM resolution_events').get() as { c: number }).c).toBe(0);
    } finally { sqlite.close(); }
  });

  it('hides a source another writer holds from a grant, as absent rather than as a stale revision', async () => {
    const { db, sqlite } = seeded();
    try {
      sqlite.query("UPDATE spores SET author = 'grant-a' WHERE id = 'source'").run();
      expect(await resolveSpore(db, SCOPE, { status: 'obsolete', event: { ...event('g', null, 'source'), action: 'obsolete' }, now: NOW, authority: { kind: 'grant', grantId: 'grant-b' } })).toBe(false);
      expect((await consolidateSpores(db, SCOPE, { wisdom: spore('w'), sources: [{ id: 'source', revision: 0 }], event: { agentId: AGENT, reason: null, sessionId: null, author: null, createdAt: NOW }, now: NOW, authority: { kind: 'grant', grantId: 'grant-b' } })).stale)
        .toEqual({ id: 'source', status: null, revision: null, expected: 0 });
    } finally { sqlite.close(); }
  });
});
