import { write, type Bound } from '../index.js';
import type { CatchupFamily } from '../projections/family.js';
import { reset } from './rebuild.js';
import { admittedSchemeSql } from './pins.js';
import { publicationPolicy } from './publication-policy.js';
import { PARSERS } from '../../ingest/parsers/registry.js';

export const PUBLICATION_REOPEN_PHASE = 'publicationReopenAdmissionsV1';
function reopenAdmissions(revision: number, failure = "p.failure IN ('event_refused','record_too_large')", prompt?: string) {
  const eligible = `d.state='live' AND p.state='failed' AND ${failure}
    ${prompt === undefined ? `AND p.reopen_revision<${revision}` : ''}
    AND NOT EXISTS(SELECT 1 FROM session_tombstones t WHERE (t.project_id,t.session_id)=(p.project_id,p.session_id))`;
  const source = {
    table: `transcript_publication p INDEXED BY idx_publication_reopen JOIN session_documents d
      ON (d.project_id,d.session_id,d.generation)=(p.project_id,p.session_id,p.generation)`,
    columns: ['p.parser_version','p.project_id','p.transcript_id','p.generation'],
    where: eligible,
    pageSize: 1,
    startKey: [-1,'','',0],
  };
  const selected = `SELECT p.project_id,p.transcript_id,p.generation,p.session_id FROM json_each(?1) k
    JOIN transcript_publication p ON (p.parser_version,p.project_id,p.transcript_id,p.generation)=
      (json_extract(k.value,'$[0]'),json_extract(k.value,'$[1]'),json_extract(k.value,'$[2]'),json_extract(k.value,'$[3]'))
    JOIN session_documents d ON (d.project_id,d.session_id,d.generation)=(p.project_id,p.session_id,p.generation)
    WHERE ${eligible}`;

  return {
    source,
    reconcile: [
      ...(prompt === undefined ? [] : [write<[keys: string]>({ name: 'publication.pinReopened', sql: `UPDATE transcripts AS t
        SET prompt_identity_scheme=${admittedSchemeSql('t.project_id', 't.session_id', 't.agent')}
        WHERE (t.project_id,t.transcript_id) IN (SELECT project_id,transcript_id FROM (${selected}))
          AND t.prompt_identity_scheme IS NULL` })]),
      write<[keys: string]>({name:`publication.armReopened${revision}`,sql:`UPDATE session_documents SET due_at=0
        WHERE (project_id,session_id,generation) IN (SELECT project_id,session_id,generation FROM (${selected}))`}),
      write<[keys: string]>({name:`publication.reopenAdmissions${revision}`,sql:`UPDATE transcript_publication AS p
        SET ${reset('p')},${prompt === undefined ? '' : `prompt_scheme=${prompt},`}reopen_revision=${revision}
        WHERE (p.project_id,p.transcript_id,p.generation) IN (SELECT project_id,transcript_id,generation FROM (${selected}))`}),
    ],
  };
}

const parsers = Object.keys(PARSERS).sort();
if (!parsers.every(agent => /^[a-z0-9-]+$/.test(agent))) throw new Error('Invalid parser name');
export const PARSER_REOPEN_PHASE = `publicationParsersX${parsers.join('X').replaceAll('-', 'H')}` as const;
const agents = parsers.map(agent => `'${agent}'`).join(',');
const available = `p.failure='parser_absent' AND EXISTS(SELECT 1 FROM transcripts t
  WHERE (t.project_id,t.transcript_id)=(p.project_id,p.transcript_id) AND t.agent IN (${agents}))`;
const PARSER_REOPEN_REVISION = 2;
const policy = publicationPolicy('t.prompt_identity_scheme', 't.agent');
const parserPhase = reopenAdmissions(PARSER_REOPEN_REVISION, available, `(SELECT ${policy.prompt} FROM transcripts t
  WHERE (t.project_id,t.transcript_id)=(p.project_id,p.transcript_id))`);
const retireParserPhase = write<[]>({ name: 'publication.retireParserReopen', sql: `DELETE FROM projection_catchup
  WHERE projection='publication_reopen' AND phase GLOB 'publicationParsers*' AND phase<>'${PARSER_REOPEN_PHASE}'` });
const seedParserPhase = write<[]>({ name: 'publication.seedParserReopen', sql: `INSERT INTO projection_catchup(projection,phase,done)
  VALUES('publication_reopen','${PARSER_REOPEN_PHASE}',0) ON CONFLICT DO NOTHING` });

/** Only the current parser set owns a cursor, including after a projection reset. */
export const seedParserReopen = (): Bound[] => [retireParserPhase.bind(), seedParserPhase.bind()];

/** Admission failures retry once per revision. A missing parser retries when its agent is in the registry. */
export const PUBLICATION_REOPEN_CATCHUP = {
  projection: 'publication_reopen',
  phases: { [PUBLICATION_REOPEN_PHASE]: reopenAdmissions(1), [PARSER_REOPEN_PHASE]: parserPhase },
} as const satisfies CatchupFamily;

/** Seeds one bounded retry of stopped publications; subsequent admission fixes declare a new revision and phase. */
export function publicationReopenSchemaStatements(): string[] {
  const {source}=PUBLICATION_REOPEN_CATCHUP.phases[PUBLICATION_REOPEN_PHASE];
  return [
    'ALTER TABLE transcript_publication ADD COLUMN reopen_revision INTEGER NOT NULL DEFAULT 0',
    `INSERT INTO projection_catchup(projection,phase,done)
      SELECT '${PUBLICATION_REOPEN_CATCHUP.projection}','${PUBLICATION_REOPEN_PHASE}',
        NOT EXISTS(SELECT 1 FROM ${source.table} WHERE ${source.where}) ON CONFLICT DO NOTHING`,
  ];
}
