import type { RelationalStore } from '../../core/adapters.js';
import { first, read } from '../index.js';
import { capabilityOnSql, learningEnabledSql } from '../settings/admission.js';
import { manualCardRequestSql } from './manual.js';

const state = read<[project: string, session: string], { agedOutAt: number | null }>({
  name: 'learningState.session', sql: 'SELECT aged_out_at AS agedOutAt FROM learning_sessions WHERE project_id=?1 AND session_id=?2',
});

/** The stored instant automatic learning closed this session, or null while it remains open. */
export async function learningAgedOutAt(db: RelationalStore, project: string, session: string): Promise<number | null> {
  return (await first(db, state.bind(project, session)))?.agedOutAt ?? null;
}

const unsummarized = read<[project: string, session: string], { learns: number; asked: number }>({ name: 'learningState.unsummarized',
  sql: `SELECT ${capabilityOnSql('l.project_id', "'vault_evolution'")} AS learns,
      ${manualCardRequestSql({ project: 'l.project_id', session: 'l.session_id' })} AS asked
    FROM learning_sessions l WHERE l.project_id=?1 AND l.session_id=?2 AND l.pending_cards>0` });

/** Whether the Project learns and a person asked for this session, while it holds turns with no summary; null while it holds none. */
export async function unsummarizedTurns(db: RelationalStore, project: string, session: string): Promise<{ learns: boolean; asked: boolean } | null> {
  const row = await first(db, unsummarized.bind(project, session));
  return row === null || row === undefined ? null : { learns: row.learns === 1, asked: row.asked === 1 };
}

const automatic = read<[], { automatic: number }>({ name: 'learningState.automatic', sql: `SELECT (${learningEnabledSql()}) AS automatic` });

/** Whether Myco learns from sessions by itself. */
export async function learnsByItself(db: RelationalStore): Promise<boolean> {
  return (await first(db, automatic.bind()))?.automatic === 1;
}
