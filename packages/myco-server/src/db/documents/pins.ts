import { read, readSet } from '../index.js';
/**
 * Which prompt-id derivation applies to a transcript: its pinned scheme.
 *
 * A transcript is pinned once, when it is registered, and the pin never changes: a trigger refuses an
 * update of a set scheme, and a parser derives every record of the transcript through it, so a reread or a later
 * declaration never names an existing prompt a second way.
 *
 * Every transcript of one agent in one session is pinned to one scheme, so a record two of
 * them hold (a replaced file, a continuation) is named one way. The group's existing pins and the scheme that already
 * read any of its unpinned transcripts are what it needs; with none, the agent's declaration; with two or more, none,
 * and the transcript is not read (`parse.ts` `scheme_conflict`). Registration decides it in its own insert
 * (`admittedSchemeSql`).
 */
import { CAPTURE_RULE_BUNDLES } from '@goondocks/myco-shared/capture-rules-data';
import { hookScheme, isPromptIdScheme, PROMPT_ID_SCHEMES, type DeclarableScheme, type PromptIdScheme, type PromptScopeReason } from '@goondocks/myco-shared/prompt-identity';
import type { RelationalStore } from '../../core/adapters.js';

/** The scheme each agent's manifest declares in this build: what a transcript registered now is pinned to. */
export const DECLARED_SCHEMES: Readonly<Record<string, DeclarableScheme>> = Object.fromEntries(
  CAPTURE_RULE_BUNDLES.map((bundle) => [bundle.name, bundle.promptIdentity.scheme]),
);

/** The scheme a transcript of `agent` registered now is pinned to; null for a transcript that names no agent this build declares. */
export const declaredScheme = (agent: string | null): DeclarableScheme | null => (agent === null ? null : DECLARED_SCHEMES[agent] ?? null);

/**
 * The scheme that read each agent's transcripts before the pin existed: its manifest's `readBeforePin`, where it names
 * one, and its declaration where it names none.
 */
export const READ_BEFORE_PIN: Readonly<Record<string, DeclarableScheme>> = Object.fromEntries(
  CAPTURE_RULE_BUNDLES.map((bundle) => [bundle.name, bundle.promptIdentity.readBeforePin ?? bundle.promptIdentity.scheme]),
);

const SQL_SAFE = /^[a-z0-9-]+$/;

function schemeByAgent(schemes: Readonly<Record<string, string>>, column = 'agent'): string {
  const arms = Object.entries(schemes).map(([agent, scheme]) => {
    if (!SQL_SAFE.test(agent) || !SQL_SAFE.test(scheme) || !Object.hasOwn(PROMPT_ID_SCHEMES, scheme)) throw new Error(`no SQL-safe agent and registered scheme: ${agent} ${scheme}`);
    return `WHEN '${agent}' THEN '${scheme}'`;
  });
  return arms.length === 0 ? 'NULL' : `CASE ${column} ${arms.join(' ')} END`;
}

/**
 * The scheme a transcript of `agent` registering into a session now is pinned to, as one expression over the store: a
 * column expression and its parameters. It reads the group as the insert that carries it writes, each read a lookup on
 * the session's group pin, so a group another writer pinned first is joined, or refused, never overridden.
 */
export function pinDecision(agent: string, group = 'g'): string {
  return `CASE WHEN ${schemeByAgent(DECLARED_SCHEMES, agent)} IS NULL OR ${group}.conflict=1 THEN NULL
    WHEN ${group}.scheme IS NULL THEN CASE WHEN ${group}.read_before=1 THEN ${schemeByAgent(READ_BEFORE_PIN, agent)}
      ELSE ${schemeByAgent(DECLARED_SCHEMES, agent)} END
    WHEN ${group}.read_before=1 AND ${group}.scheme<>${schemeByAgent(READ_BEFORE_PIN, agent)} THEN NULL ELSE ${group}.scheme END`;
}
/** The scheme a transcript registering now is pinned to (`pinDecision` over its group), over the slots naming its session and agent. */
export const admittedSchemeSql = (project: string, session: string, agent: string): string =>
  `(SELECT CASE WHEN EXISTS(SELECT 1 FROM projection_catchup WHERE projection='publication_pins' AND phase='publicationPinGroups' AND done=1)
    THEN ${pinDecision('r.agent')} END FROM (SELECT ${project} project_id,${session} session_id,${agent} agent) r
    LEFT JOIN document_group_pins g ON (g.project_id,g.session_id,g.agent)=(r.project_id,r.session_id,COALESCE(r.agent,'')))`;

const pinsReady = read<[], {done:number}>({name:'publication.pinsReadiness',sql:"SELECT done FROM projection_catchup WHERE projection='publication_pins' AND phase='publicationPinGroups'"});
export async function publicationPinsReady(db:RelationalStore):Promise<boolean> {
  const [rows]=await readSet(db,pinsReady.bind());
  return rows[0]?.done===1;
}

/** The checkpoint generation of each scheme, over a `transcripts` row's pinned scheme; a transcript with none has none. */
export const SCHEME_GENERATION_SQL = `CASE prompt_identity_scheme ${Object.entries(PROMPT_ID_SCHEMES).map(([scheme, entry]) => {
  if (!SQL_SAFE.test(scheme) || !Number.isSafeInteger(entry.generation)) throw new Error(`scheme ${scheme} names no SQL-safe name and generation`);
  return `WHEN '${scheme}' THEN ${entry.generation}`;
}).join(' ')} END`;

/** The checkpoint generation of one scheme. */
export const schemeGeneration = (scheme: PromptIdScheme): number => PROMPT_ID_SCHEMES[scheme].generation;

/** A pinned scheme as a hook names its prompts (`hookScheme`), over a column holding one; a scheme with no `hookIdentity` is its own name. */
const HOOK_SCHEME_SQL = (column: string): string => {
  const arms = Object.keys(PROMPT_ID_SCHEMES).filter((scheme) => isPromptIdScheme(scheme) && hookScheme(scheme) !== scheme)
    .map((scheme) => `WHEN '${scheme}' THEN '${hookScheme(scheme as PromptIdScheme)}'`);
  return arms.length === 0 ? column : `CASE ${column} ${arms.join(' ')} ELSE ${column} END`;
};
/** Each agent's declaration as its hooks name it. */
const HOOK_DECLARED_SCHEMES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(DECLARED_SCHEMES).map(([agent, scheme]) => [agent, hookScheme(scheme)]),
);

/**
 * Whether a prompt id derived under a scheme names a prompt of the session as the Deployment names them. The scheme is
 * the one a hook names under (`hookScheme`), and a transcript pinned to a scheme whose hook derives by it shares it. Once the
 * session has a primary transcript, every primary transcript of it is pinned to that scheme: one pinned to another,
 * or pinned to none (it names no agent this Deployment declares), names its prompts some other way or not at all.
 * Before one is registered, the scheme the session's agent declares, which its transcript will be pinned to; a session
 * whose agent this build declares nothing for takes the scheme as named. `project` and `session` are the slots naming the
 * session and `hook` the slot holding the scheme as its hook names it (`hookScheme`); positionally, `SCHEME_SHARED_SQL` is
 * bound as `(projectId, sessionId, scheme)` by `schemeSharedParams`.
 */
export const schemeSharedSql = (project: string, session: string, hook: string): string => `(CASE WHEN NOT EXISTS(SELECT 1 FROM projection_catchup WHERE projection='publication_pins' AND phase='publicationPinsReady' AND done=1)
    THEN CASE WHEN EXISTS(SELECT 1 FROM transcripts t WHERE t.project_id=${project} AND t.session_id=${session} AND t.role='primary')
      THEN NOT EXISTS(SELECT 1 FROM (SELECT COALESCE(t.prompt_identity_scheme,${pinDecision('t.agent')}) pin FROM transcripts t
          LEFT JOIN (SELECT COALESCE(agent,'') agent,MIN(NULLIF(prompt_identity_scheme,'')) scheme,COUNT(DISTINCT NULLIF(prompt_identity_scheme,''))>1 conflict,
              MAX(prompt_identity_scheme IS NULL AND (parser_version>0 OR parsed_at IS NOT NULL OR parsed_offset>0)) read_before
            FROM transcripts WHERE project_id=${project} AND session_id=${session} GROUP BY COALESCE(agent,'')) g ON g.agent=COALESCE(t.agent,'')
          WHERE t.project_id=${project} AND t.session_id=${session} AND t.role='primary')
        WHERE pin IS NULL OR ${HOOK_SCHEME_SQL('pin')}<>${hook})
      ELSE COALESCE((SELECT ${schemeByAgent(HOOK_DECLARED_SCHEMES, 's.agent')} FROM sessions s WHERE s.project_id=${project} AND s.session_id=${session}),${hook})=${hook} END
    WHEN EXISTS (SELECT 1 FROM document_pin_totals t WHERE t.project_id = ${project} AND t.session_id = ${session} AND t.role = 'primary' AND t.transcripts>0)
    THEN NOT EXISTS (SELECT 1 FROM document_pin_totals t WHERE t.project_id = ${project} AND t.session_id = ${session} AND t.role = 'primary' AND t.transcripts>0
      AND (t.prompt_identity_scheme = '' OR ${HOOK_SCHEME_SQL('t.prompt_identity_scheme')} <> ${hook}))
    ELSE COALESCE((SELECT ${schemeByAgent(HOOK_DECLARED_SCHEMES, 's.agent')} FROM sessions s WHERE s.project_id = ${project} AND s.session_id = ${session}), ${hook}) = ${hook} END)`;
const SCHEME_SHARED_SQL = schemeSharedSql('?', '?', '?');
const schemeSharedParams = (projectId: string, sessionId: string, scheme: PromptIdScheme): unknown[] => {
  const params=[projectId, sessionId, projectId, sessionId, hookScheme(scheme), projectId, sessionId, hookScheme(scheme), hookScheme(scheme)];
  const building=[projectId, sessionId, projectId, sessionId, projectId, sessionId, hookScheme(scheme), projectId, sessionId, hookScheme(scheme), hookScheme(scheme)];
  return [...building,...params];
};

const shared = read<unknown[], {shared:number}>({name:'publication.sharesSessionScheme',sql:`SELECT ${SCHEME_SHARED_SQL} AS shared`});

/** Whether a prompt id derived under `scheme` names a prompt of the session as the Deployment names them (`SCHEME_SHARED_SQL`). */
export async function sharesSessionScheme(db: RelationalStore, projectId: string, sessionId: string, scheme: PromptIdScheme): Promise<boolean> {
  const [rows] = await readSet(db,shared.bind(...schemeSharedParams(projectId,sessionId,scheme)));
  return rows[0]?.shared === 1;
}

/** How a delivery names the prompt that carried it: the prompt by its id under `scheme`, or why it names none. */
export interface DeliveredNaming {
  projectId: string;
  sessionId: string;
  at: number;
  promptId: string | null;
  scopeReason: PromptScopeReason | null;
  /** The scheme `promptId` is derived by, where the member named it; absent from a member that names none. */
  scheme?: PromptIdScheme | null;
}

