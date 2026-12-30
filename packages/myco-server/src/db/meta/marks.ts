import type { RelationalStore } from '../../core/adapters.js';
import { admittedText, EVERY_PROJECT } from '../../core/viewer-scope.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { admittedStatement, bindAdmitted } from '../auth/admitted-page.js';
import { latestLiveCapture } from '../capture/live.js';
import { read, readSet, write } from '../index.js';
import { WORK_HISTORY_PROJECTION, WORK_HISTORY_RETAINED_PHASE } from '../runs/history-schema.js';
import { RUN_ADMISSION_PROJECTION } from '../runs/live.js';
import { RUN_HOUR_PROJECTION } from '../runs/run-hours.js';

/**
 * What moved since the last answer. `attention` is the server's own notices and `machines` the releases machines
 * report, which an administrator alone reads; `projects` is whose changes these are, absent from marks that could not be read.
 */
export interface ChangeMarks { runs: string; sessions: string; knowledge: string; attention?: string; machines?: string; projects?: string }

const revisions = read<[], { kind: string; revision: number }>({ name: 'meta.changeMarks', sql: 'SELECT kind,revision FROM change_marks' });

/** Moves the mark of the releases machines report, so a heartbeat tells of one without reading any machine. */
export const moveMachines = write<[]>({ name: 'meta.moveMachines', sql: "INSERT INTO change_marks(kind,revision) VALUES('machines',1) ON CONFLICT(kind) DO UPDATE SET revision=revision+1" });

/** The mark of the server's own notices, for a write that no table's trigger announces: moved where run `?2` holds the store check outcome at `?1`. */
export const moveAttentionForCheck = write<[key: string, runId: string]>({ name: 'meta.moveAttentionForCheck',
  sql: "UPDATE change_marks SET revision=revision+1 WHERE kind='attention' AND EXISTS(SELECT 1 FROM schema_meta WHERE key=?1 AND json_extract(value,'$.runId')=?2)" });

interface AdmittedMarks { runs: number; plans: number; documents: number; unlearned: number; revision: number; dirty: number; pending: number; ready: number; projects: string }
/**
 * The same from the admitted Projects' own counters, one row of each per Project, so a change anywhere else moves
 * nothing. `unlearned` counts sessions closed without being learned, which a session's page says and no run announces;
 * a curation waiting since 0 counts apart from none waiting; `ready` is whether the run histories are counted yet, which changes what every reader's pages show.
 */
const admittedMarks = admittedStatement<AdmittedMarks>('meta.changeMarksAdmitted', `SELECT
    COALESCE(SUM(m.runs),0) AS runs,COALESCE(SUM(m.plans),0) AS plans,COALESCE(SUM(m.sessions),0) AS documents,COALESCE(SUM(l.aged_out_sessions),0) AS unlearned,
    COALESCE(SUM(c.revision),0) AS revision,COALESCE(SUM(c.dirty),0) AS dirty,COALESCE(SUM(c.pending_at+1),0) AS pending,
    (SELECT COUNT(*) FROM projection_catchup WHERE done=1 AND projection IN ('${RUN_ADMISSION_PROJECTION}','${RUN_HOUR_PROJECTION}','${WORK_HISTORY_PROJECTION}')
      AND (projection<>'${WORK_HISTORY_PROJECTION}' OR phase='${WORK_HISTORY_RETAINED_PHASE}')) AS ready,
    json_group_array(v.project_id) AS projects
  FROM v LEFT JOIN project_change_marks m ON m.project_id=v.project_id
    LEFT JOIN spore_curation_changes c ON c.project_id=v.project_id
    LEFT JOIN learning_project_counts l ON l.project_id=v.project_id`, { archived: true });

const admittedIds = admittedStatement<{ project_id: string }>('meta.admittedIds', 'SELECT project_id FROM v', { archived: true });
/** Every Project a reader is admitted to, archived ones included, so archiving one changes nobody's scope. */
export async function admittedProjectsText(db: RelationalStore, admitted: AdmittedProjects): Promise<string> {
  if (admitted.kind === 'unrestricted') return EVERY_PROJECT;
  const [rows] = await readSet(db, bindAdmitted(admittedIds, admitted));
  return admittedText(rows.map(row => row.project_id));
}

/** One who reads every Project follows the server's own revisions; anyone else, the Projects they are admitted to. */
export async function todayMarks(db: RelationalStore, admitted: AdmittedProjects): Promise<ChangeMarks> {
  if (admitted.kind === 'unrestricted') {
    const [marks, sessions] = await readSet(db, revisions.bind(), latestLiveCapture(admitted));
    const at = (kind: string) => marks.find(row => row.kind === kind)?.revision ?? '';
    return { runs: String(at('runs')), sessions: `${sessions[0]?.at ?? ''}|${at('sessions')}`, knowledge: `${at('curation')}|${at('plans')}|${at('learning')}`, attention: String(at('attention')), machines: String(at('machines')), projects: EVERY_PROJECT };
  }
  const [[moved], sessions] = await readSet(db, bindAdmitted(admittedMarks, admitted), latestLiveCapture(admitted));
  const { runs, ready, documents, unlearned, revision, dirty, pending, plans, projects } = moved!;
  return { runs: `${runs}.${ready}`, sessions: `${sessions[0]?.at ?? ''}|${documents}.${unlearned}`, knowledge: `${revision}.${dirty}.${pending}|${plans}`, projects: admittedText(JSON.parse(projects) as string[]) };
}
