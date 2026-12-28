import { expect, it } from 'bun:test';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { commit } from '@myco-server-worker/db/index.js';
import { sessionProgressStatement } from '@myco-server-worker/db/learning/progress.js';
import { readQuietPolicy } from '@myco-server-worker/db/learning/quiet-policy.js';
import { catchUpPhase } from '@myco-server-worker/db/projections/catchup.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { withDocumentStores } from './helpers/document-stores.js';
import { changingAtStatement } from './helpers/store-faults.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

type Card = { key: string; state?: 'pending' | 'carded'; covered?: 0 | 1; signal?: string | null; due?: number | null; carded?: number };

async function sessionRow(db: RelationalStore, session: string, activity: number | null = NOW - HOUR, extra = '') {
  await db.prepare(`INSERT INTO learning_sessions(project_id,session_id,init_state,source_activity_at) VALUES('project',?,'ready',?)`).bind(session, activity).run();
  if (extra !== '') await db.prepare(`UPDATE learning_sessions SET ${extra} WHERE session_id=?`).bind(session).run();
}

function addCard(db: RelationalStore, session: string, card: Card) {
  return db.prepare(`INSERT INTO turn_cards(project_id,session_id,turn_key,state,covered,signal,due_at,carded_at,created_at,source_activity_at)
    VALUES('project',?,?,?,?,?,?,?,1,?)`).bind(session, card.key, card.state ?? 'pending', card.covered ?? 0, card.signal ?? null, card.due ?? null, card.carded ?? null, NOW).run();
}

const counts = (db: RelationalStore, session: string) => db.prepare(
  'SELECT pending_cards,due_cards,signal_cards,last_carded_at,counted FROM learning_sessions WHERE session_id=?').bind(session).first();
const rollup = (db: RelationalStore) => db.prepare(
  "SELECT pending_cards,due_cards,signal_cards,ready_sessions,aged_out_sessions FROM learning_project_counts WHERE project_id='project'").first();

it('counts a session row that arrives after its cards, as a restore delivers them', async () => {
  await withDocumentStores(async db => {
    await addCard(db, 'late', { key: 'c1', state: 'carded', signal: 'low', carded: NOW });
    await addCard(db, 'late', { key: 'c2' });
    await sessionRow(db, 'late');
    expect(await counts(db, 'late')).toMatchObject({ pending_cards: 1, due_cards: 1, signal_cards: 1, last_carded_at: NOW, counted: 1 });
    expect(await rollup(db)).toMatchObject({ pending_cards: 1, due_cards: 1, signal_cards: 1 });
  });
});

const IDLE_CLOSE = 'agent.titling_idle_close_minutes';
const heldQuiet = (db: RelationalStore) => db.prepare("SELECT quiet_at,quiet_generation FROM learning_sessions WHERE session_id='held'").first();

it('records no completion for a session whose only carded card was reset and then forgotten', async () => {
  await withDocumentStores(async db => {
    await sessionRow(db, 'gone', NOW - HOUR, 'max_seq=7,learned_seq=3');
    await addCard(db, 'gone', { key: 'only', state: 'carded', covered: 1, signal: 'low', carded: NOW });
    await db.prepare("UPDATE turn_cards SET state='pending',covered=0 WHERE session_id='gone'").run();
    await db.prepare("DELETE FROM turn_cards WHERE session_id='gone'").run();
    await commit(db, sessionProgressStatement('project', 'gone', NOW + 1));
    expect(await db.prepare("SELECT learned_seq,last_completed_at,last_completed_reason FROM learning_sessions WHERE session_id='gone'").first())
      .toEqual({ learned_seq: 3, last_completed_at: null, last_completed_reason: null });
  });
});

it('does not activate a newer idle-close generation from a stale final page', async () => {
  await withDocumentStores(async db => {
    await db.prepare("INSERT INTO sessions(project_id,session_id,created_by_token_id,first_received_at,last_received_at) VALUES('project','held','t',1,?)").bind(NOW).run();
    await sessionRow(db, 'held');
    expect(await settingsWriter(db).setLeaf(IDLE_CLOSE, 600, 'owner', NOW)).toEqual({ applied: true });
    const raced = changingAtStatement(db, 'learningQuietPolicy.activate', async () => {
      expect(await settingsWriter(db).setLeaf(IDLE_CLOSE, 30, 'owner', NOW)).toEqual({ applied: true });
    });
    await catchUpPhase(raced.store, 'learningQuietPolicy', NOW);
    expect(raced.landed()).toBe(true);
    expect(await readQuietPolicy(db)).toMatchObject({ pendingMinutes: 30, effectiveMinutes: 120, state: 'building' });

    await catchUpPhase(db, 'learningQuietPolicy', NOW);
    expect(await readQuietPolicy(db)).toMatchObject({ pendingMinutes: null, effectiveMinutes: 30, state: 'active' });
    expect(await heldQuiet(db)).toMatchObject({ quiet_at: NOW + 30 * 60_000 });
  });
});
