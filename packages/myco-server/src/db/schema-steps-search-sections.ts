import { changed, trigger } from './ddl.js';
import { sectionCandidate, waitingSectionPlan } from './search/sections.js';
import { newSourceRevision } from './schema-v20.js';
import { eligibleEmbeddingSource, SECTION_SOURCE } from './embedding-sources.js';
import { refreshEmbeddingDue } from './embedding-due.js';
import { queueRetirementSql } from './embedding-retirement.js';
import { passedOverTriggers } from './embeddings/passed-over.js';
import { sourceStateTriggers } from './embeddings/state.js';
import { changing, reaching, retiring, type SchemaStep } from './schema-step.js';
import { NEXT_SEARCH_SECTIONS } from './schema-vNEXT-search-sections.js';

/** Due and retirement triggers share one eligibility predicate with their bounded initialization reads. */
const body = (sql: string) => sql.trimEnd().replace(/;$/, '');
const queueTriggers = ['embedding_versions', 'embedding_receipts', 'embedding_source_failures'].flatMap(table =>
  ['INSERT', 'UPDATE', 'DELETE'].flatMap(op => {
    const rows = op === 'INSERT' ? ['NEW'] : op === 'DELETE' ? ['OLD'] : ['OLD', 'NEW'];
    const receipt = table === 'embedding_receipts';
    const event = (columns: string) => op === 'UPDATE' ? `UPDATE OF project_id,type,record_id,revision,${columns}` : op;
    const due = trigger(`${table}_due_${op.toLowerCase()}`, table, table === 'embedding_source_failures' ? op : event(receipt ? 'model_key,id,ready' : 'attempted_at'),
      rows.map(row => body(refreshEmbeddingDue(row, undefined, undefined, eligibleEmbeddingSource))));
    if (table === 'embedding_source_failures') return [due];
    const retire = rows.map(row => body(queueRetirementSql(`project_id=${row}.project_id AND type=${row}.type AND record_id=${row}.record_id`, eligibleEmbeddingSource)));
    if (receipt && op !== 'INSERT') retire.push(`DELETE FROM embedding_retirement_queue
      WHERE project_id=OLD.project_id AND model_key=OLD.model_key AND id=OLD.id
      AND NOT EXISTS(SELECT 1 FROM embedding_receipts WHERE project_id=OLD.project_id AND model_key=OLD.model_key AND id=OLD.id)`);
    return [due, trigger(`${table}_retirement_${op.toLowerCase()}`, table, receipt ? event('model_key,id,ready,updated_at') : op === 'UPDATE' ? 'UPDATE OF project_id,type,record_id,revision' : op, retire)];
  }));
const refreshed = [...queueTriggers, ...sourceStateTriggers(), ...passedOverTriggers()];
const parent = (row: string) => `project_id=${row}.project_id AND kind='plan' AND source_key=${row}.plan_key`;
const children = (row: string) => `project_id=${row}.project_id AND section_plan=${row}.plan_key`;
const inputs = ['title', 'content', 'blob_key', 'status', 'session_id', 'created_at', 'prompt_id', 'content_hash'];
const invalidate = `UPDATE search_documents SET section_state=NULL WHERE ${parent('NEW')}`;
const clear = `DELETE FROM search_documents WHERE ${children('OLD')}`;
const section = (row: string) => `${row}.source_key=${row}.section_key`;

export const SEARCH_SECTIONS_STEP: SchemaStep = {
  version: NEXT_SEARCH_SECTIONS,
  statements: [
    'ALTER TABLE search_documents ADD COLUMN section_plan TEXT',
    'ALTER TABLE search_documents ADD COLUMN section_heading TEXT',
    'ALTER TABLE search_documents ADD COLUMN section_key TEXT',
    'CREATE INDEX IF NOT EXISTS idx_search_sections_session ON search_documents(project_id,session_id) WHERE section_plan IS NOT NULL',
    'ALTER TABLE search_documents ADD COLUMN section_state INTEGER',
    'CREATE INDEX IF NOT EXISTS idx_search_sections_plan ON search_documents(project_id,section_plan) WHERE section_plan IS NOT NULL',
    `CREATE INDEX IF NOT EXISTS idx_search_sections_due ON search_documents(project_id,source_key) WHERE ${waitingSectionPlan('')}`,
    ...refreshed.flatMap(t => [`DROP TRIGGER IF EXISTS ${t.name}`, t.sql]),
    trigger('search_sections_insert', 'search_documents', 'INSERT',
      body(newSourceRevision(SECTION_SOURCE)), section('NEW')).sql,
    trigger('search_sections_delete', 'search_documents', 'DELETE',
      "DELETE FROM embedding_versions WHERE project_id=OLD.project_id AND type='section' AND record_id=OLD.source_key", section('OLD')).sql,
    trigger('search_sections_tombstone', 'session_tombstones', 'INSERT',
      'DELETE FROM search_documents WHERE project_id=NEW.project_id AND session_id=NEW.session_id AND section_plan IS NOT NULL').sql,
    trigger('search_sections_plan_edit', 'plans', `UPDATE OF ${inputs.join(',')}`, [
      invalidate, `${clear} AND (NEW.status NOT IN ('active','in_progress') OR NOT ${sectionCandidate('NEW.content')} OR OLD.session_id IS NOT NEW.session_id OR OLD.created_at IS NOT NEW.created_at)`,
    ], changed(inputs)).sql,
    trigger('search_sections_plan_delete', 'plans', 'DELETE', clear).sql,
    trigger('search_sections_proved', 'search_blob_refs', 'INSERT', invalidate).sql,
    trigger('search_sections_unproved', 'search_blob_refs', 'DELETE', [
      `UPDATE search_documents SET section_state=NULL WHERE ${parent('OLD')}`,
      `${clear} AND EXISTS (SELECT 1 FROM plans p WHERE p.project_id=OLD.project_id AND p.plan_key=OLD.plan_key AND p.blob_key=OLD.blob_key)`,
    ]).sql,
  ],
  reaches: [
    ...changing(['search_documents'], 'Section passages share the search projection, its full-text index and its catch-up frontier.'),
    ...reaching([...new Set(['plans','session_tombstones','search_blob_refs', ...refreshed.map(t => t.table)])], 'Section revisions follow their plan, body proof and model receipts.'),
  ],
  retires: retiring('trigger', refreshed.map(t => t.name), 'The embedding job admits current section revisions.'),
};
