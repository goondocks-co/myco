import { jsonKeys, trigger } from '../ddl.js';
import { assertion, write } from '../index.js';
import type { CatchupFamily } from '../projections/family.js';

const projection = 'session_content';
const phase = 'settledEmptySessions';
const unsettled = "state<>'active' OR unfinished<>0";

/** Each catalog count covers one kind of record that admits a session. */
export const documentHasContent = (row: string) => `(${row}.prompts>0 OR ${row}.replies>0 OR ${row}.tool_calls>0 OR ${row}.plans>0)`;

/** Settled publication covers every registered byte and leaves no recorded content or pending input. */
const settledEmpty = (doc: string) => `${doc}.state='live' AND ${doc}.generation IS NOT NULL
  AND ${doc}.due_at IS NULL AND ${doc}.publication_after IS NULL
  AND NOT ${documentHasContent(doc)}
  AND EXISTS (SELECT 1 FROM document_publication_ready WHERE (project_id,session_id)=(${doc}.project_id,${doc}.session_id))
  AND NOT EXISTS (SELECT 1 FROM document_publication_totals s
    LEFT JOIN document_publication_totals f ON (f.project_id,f.session_id,f.kind,f.generation)=(s.project_id,s.session_id,'frontier',${doc}.generation)
    WHERE (s.project_id,s.session_id,s.kind,s.generation)=(${doc}.project_id,${doc}.session_id,'source',0)
      AND s.sources>0 AND (s.bytes<>-COALESCE(f.bytes,0) OR
        (s.bytes=0 AND NOT EXISTS (SELECT 1 FROM transcript_publication
          WHERE (project_id,session_id,generation)=(${doc}.project_id,${doc}.session_id,${doc}.generation)))))
  AND NOT EXISTS (SELECT 1 FROM transcript_publication INDEXED BY idx_transcript_publication_session
    WHERE (project_id,session_id,generation)=(${doc}.project_id,${doc}.session_id,${doc}.generation) AND (${unsettled}))
  AND NOT EXISTS (SELECT 1 FROM publish_queue WHERE (project_id,session_id)=(${doc}.project_id,${doc}.session_id))`;

const withdraw = (keys: string) => `UPDATE sessions SET holds_content=0
  WHERE (project_id,session_id) IN (${keys}) AND holds_content=1`;

export const withdrawSettledContentTrigger = trigger('session_documents_settled_content', 'session_documents',
  'UPDATE OF due_at,publication_after', withdraw('SELECT NEW.project_id,NEW.session_id'), settledEmpty('NEW')).sql;

const reconcile = write<[string]>({ name: 'sessionContent.settledEmptyPage', sql: withdraw(`
  SELECT d.project_id,d.session_id FROM (${jsonKeys(['project_id', 'session_id'])}) k
    CROSS JOIN session_documents d ON (d.project_id,d.session_id)=(k.project_id,k.session_id)
    WHERE ${settledEmpty('d')}`) });

const publicationReady = assertion<[]>({ name: 'sessionContent.publicationReady', sql: `SELECT CASE WHEN
  NOT EXISTS (SELECT 1 FROM projection_catchup WHERE projection='publication' AND done=0)
  THEN 1 ELSE json_extract('[]','$[publication_totals_building]') END` });

export const SESSION_CONTENT_CATCHUP = {
  projection,
  phases: {
    [phase]: { source: { table: 'session_documents', columns: ['project_id', 'session_id'], unique: true },
      frontier: () => [publicationReady.bind()], reconcile: [reconcile] },
  },
} as const satisfies CatchupFamily;

export const seedSettledContent = `INSERT INTO projection_catchup(projection,phase,done)
  SELECT '${projection}','${phase}',NOT EXISTS(SELECT 1 FROM session_documents) ON CONFLICT DO NOTHING`;
