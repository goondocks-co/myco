import { notTombstonedSql } from '../session-read-model.js';
import type { RelationalStore } from '../../core/adapters.js';
import { read, readSet, write, type Bound } from '../index.js';
import { allocateDocId } from './documents-schema.js';
import { registeredObjectKeySql } from '../storage/registered-object-key.js';

/** A plan document waits for its section projection. Stored bodies enter the queue once indexed. */
export const sectionCandidate = (body: string) => `(${body} IS NULL OR instr(${body},'#')>0)`;
export const waitingSectionPlan = (prefix: string) =>
  `${prefix}kind='plan' AND ${prefix}section_state IS NULL AND ${sectionCandidate(`${prefix}body`)}`;
export const SECTION_WORK = `FROM search_documents d INDEXED BY idx_search_sections_due
  CROSS JOIN plans p ON p.project_id=d.project_id AND p.plan_key=d.source_key
  WHERE ${waitingSectionPlan('d.')} AND (p.blob_key IS NULL OR NOT EXISTS (
    SELECT 1 FROM search_blobs b WHERE b.project_id=d.project_id AND b.blob_key=p.blob_key AND b.state='pending'))`;

interface PlanInput {
  project: string; plan: string; event: string; hash: string | null;
}
interface WaitingPlan extends PlanInput { title: string | null; content: string | null; object_key: string | null }
const waitingSql = `SELECT p.project_id AS project,p.plan_key AS plan,p.event_id AS event,p.content_hash AS hash,p.title,p.content,
    (SELECT ${registeredObjectKeySql('r.project_id','r.blob_key')} FROM search_blob_refs r
      WHERE r.project_id=p.project_id AND r.plan_key=p.plan_key AND r.blob_key=p.blob_key) AS object_key
    ${SECTION_WORK}`;
const waiting = read<[], WaitingPlan>({ name: 'searchSections.waiting', sql: `${waitingSql} ORDER BY d.project_id,d.source_key LIMIT 1` });
const named = read<[project: string, plan: string], WaitingPlan>({ name: 'searchSections.named', sql:
  `${waitingSql} AND d.project_id=?1 AND d.source_key=?2` });

export async function waitingPlan(db: RelationalStore, key?: { project: string; plan: string }): Promise<WaitingPlan | null> {
  const [rows] = await readSet(db, key ? named.bind(key.project, key.plan) : waiting.bind());
  return rows[0] ?? null;
}

export interface Passage { key: string; section: string; heading: string; body: string }
type PlanSlots = [project: string, plan: string, event: string, hash: string | null];
const current = `p.project_id=?1 AND p.plan_key=?2 AND p.event_id=?3 AND p.content_hash IS ?4
  AND ${notTombstonedSql('p')} AND p.status IN ('active','in_progress') AND (p.blob_key IS NULL OR EXISTS (
    SELECT 1 FROM search_blob_refs r WHERE r.project_id=p.project_id AND r.plan_key=p.plan_key AND r.blob_key=p.blob_key))`;
const parent = `project_id=?1 AND kind='plan' AND source_key=?2 AND section_state IS NULL`;
const pending = `EXISTS (SELECT 1 FROM search_documents WHERE ${parent})`;
const prune = write<[...PlanSlots, keys: string]>({ name: 'searchSections.prune', sql:
  `DELETE FROM search_documents WHERE project_id=?1 AND section_plan=?2 AND ${pending}
    AND EXISTS (SELECT 1 FROM plans p WHERE ${current}) AND source_key NOT IN (SELECT value FROM json_each(?5))` });
const append = write<[...PlanSlots, passages: string]>({ name: 'searchSections.append', sql:
  `INSERT INTO search_documents(doc_id,project_id,kind,source_key,session_id,record_at,facets,headline,body,section_plan,section_heading,section_key)
    SELECT ${allocateDocId('d.record_at', 'ROW_NUMBER() OVER (ORDER BY j.key)-1')},d.project_id,'chunk',json_extract(j.value,'$.key'),d.session_id,d.record_at,
      replace(d.facets,' kplan ',' ksection '),COALESCE(p.title,'Plan') || ' / ' || json_extract(j.value,'$.heading'),
      json_extract(j.value,'$.body'),p.plan_key,json_extract(j.value,'$.heading'),json_extract(j.value,'$.section')
    FROM plans p CROSS JOIN search_documents d ON d.project_id=p.project_id AND d.kind='plan' AND d.source_key=p.plan_key
      CROSS JOIN json_each(?5) j WHERE ${current} AND d.section_state IS NULL
    ON CONFLICT(project_id,kind,source_key) DO UPDATE SET facets=excluded.facets WHERE facets<>excluded.facets` });
const retireWhole = write<PlanSlots>({ name: 'searchSections.retireWhole', sql:
  `DELETE FROM embedding_versions WHERE project_id=?1 AND type='plan' AND record_id=?2 AND ${pending}
    AND EXISTS (SELECT 1 FROM plans p WHERE ${current})` });
const finish = write<[...PlanSlots, split: number]>({ name: 'searchSections.finish', sql:
  `UPDATE search_documents SET section_state=?5 WHERE ${parent} AND EXISTS (
    SELECT 1 FROM plans p WHERE p.project_id=?1 AND p.plan_key=?2 AND p.event_id=?3 AND p.content_hash IS ?4)` });

/** Install only changed sections under the current event and proof, in the plan writer's or indexer's commit. */
export function sectionWrites(input: PlanInput, pages: Passage[][]): Bound[] {
  const slots: PlanSlots = [input.project, input.plan, input.event, input.hash];
  return [
    prune.bind(...slots, JSON.stringify(pages.flatMap(page => page.map(row => row.key)))),
    ...pages.map(page => append.bind(...slots, JSON.stringify(page))),
    ...(pages.length ? [retireWhole.bind(...slots)] : []),
    finish.bind(...slots, pages.length ? 1 : 0),
  ];
}
