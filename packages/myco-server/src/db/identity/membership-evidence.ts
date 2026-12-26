import { MACHINE_SETTING_SPECS, resolveMachineSetting } from '@goondocks/myco-shared/member-protocol';
import { membershipUpgradeRefusal, membershipUpgradeSource } from '@goondocks/myco-shared/vocabulary';
import { USER_AGENT_ID } from '../../constants.js';
import { assertion, read, refusalCode } from '../index.js';

/** The records that can say who worked in a Project. */
export type EvidenceSource = Exclude<typeof membershipUpgradeSource.values[number], 'member_credentials' | 'enrollment_authorities'>;
type Row = Readonly<Record<string, unknown>>;
export type Key = readonly string[];
const source = membershipUpgradeSource.key;
const roots = 'capture.connect_roots';
const changed = refusalCode(membershipUpgradeRefusal.key.membership_page_changed);

// Narrow identity pages fit one JSON bind. A single settings map can itself name 256 Projects.
const PAGE = 128;
const SETTINGS_PAGE = 1;

const deleted = 'EXISTS (SELECT 1 FROM session_tombstones t WHERE (t.project_id,t.session_id)=(s.project_id,s.session_id))';
const owner = "COALESCE(c.member_id,CASE WHEN r.provenance='recorded' THEN r.owner_member_id END)";
const uploader = (token: 'created_by_token_id' | 'token_id') => ({
  join: `LEFT JOIN member_credentials c ON c.id=s.${token}
    LEFT JOIN raw_credentials r ON r.token_id=s.${token}
    LEFT JOIN machine_claims mc ON mc.machine_id=c.machine_id
    LEFT JOIN machine_claims origin ON origin.machine_id=NULLIF(s.machine_id,'')`,
  fields: {
    member: owner,
    conflict: `(c.id IS NOT NULL AND r.owner_member_id IS NOT NULL AND r.owner_member_id<>c.member_id)
      OR (mc.member_id IS NOT NULL AND mc.member_id<>${owner})
      OR (origin.member_id IS NOT NULL AND origin.member_id<>${owner})
      ${token === 'created_by_token_id' ? 'OR (c.machine_id IS NOT NULL AND s.machine_id IS NOT NULL AND c.machine_id<>s.machine_id)' : ''}`,
  },
});

export interface Fact extends Row {
  member?: string;
  conflict?: number;
  ignored?: number;
  project_id?: string;
  value?: string | null;
  token_id?: string;
  created_by_token_id?: string;
  machine_id?: string;
}

function selection(table: EvidenceSource, keys: string[], columns: string[], options: {
  limit?: number; join?: string; fields?: Record<string, string>; ignored?: string; where?: string;
} = {}) {
  const limit = options.limit ?? PAGE;
  const order = keys.join(',');
  const select = `SELECT json_array(${order}) AS cursor FROM ${table}`;
  const name = `placement.${table.replaceAll('_', '')}`;
  const first = read<[], { cursor: string }>({ name: `${name}First`,
    sql: `${select}${options.where ? ` WHERE ${options.where}` : ''} ORDER BY ${order} LIMIT ${limit}` });
  const next = read<[cursor: string], { cursor: string }>({ name: `${name}Next`,
    sql: `${select} WHERE (${order})>(${keys.map((_, i) => `json_extract(?1,'$[${i}]')`).join(',')})${options.where ? ` AND ${options.where}` : ''} ORDER BY ${order} LIMIT ${limit}` });
  const facts = { ...Object.fromEntries([...keys, ...columns].map(column => [column, `s.${column}`])),
    ...options.fields, ignored: options.ignored ?? '0' };
  const fields = Object.entries(facts).map(([name, expression]) => `'${name}',${expression}`).join(',');
  const liveSession = table === source.sessions
    ? "NOT EXISTS (SELECT 1 FROM session_tombstones d WHERE (d.project_id,d.session_id)=(json_extract(j.value,'$[0]'),json_extract(j.value,'$[1]'))) AND " : '';
  const from = `FROM json_each(?1) j LEFT JOIN ${table} s ON ${liveSession} ${keys.map((key, i) => `s.${key}=json_extract(j.value,'$[${i}]')`).join(' AND ')}
    ${options.join ?? ''}`;
  const payload = `json_object(${fields})`;
  const page = read<[keys: string], { fact: string }>({ name, sql: `SELECT ${payload} AS fact ${from} ORDER BY j.key` });
  const agrees = assertion<[keys: string, facts: string]>({ name: `${name}Held`, refusal: changed,
    when: `NOT EXISTS (SELECT 1 ${from} WHERE ${payload} IS NOT json_extract(?2,'$['||j.key||']'))` });
  return { keys, columns, first, next, limit, page, agrees };
}

const sources = {
  sessions: selection(source.sessions, ['project_id','session_id'], ['created_by_token_id','machine_id'],
    { ...uploader('created_by_token_id'), ignored: 's.session_id IS NULL' }),
  spores: selection(source.spores, ['project_id','id'], ['author','agent_id','session_id'], {
    fields: { member: 's.author' }, ignored: `s.agent_id<>'${USER_AGENT_ID}' OR ${deleted}
      OR EXISTS (SELECT 1 FROM external_grants g WHERE g.id=s.author)`,
  }),
  plans: selection(source.plans, ['project_id','plan_key'], ['token_id','machine_id','session_id'],
    { ...uploader('token_id'), ignored: deleted }),
  machine_settings: selection(source.machine_settings, ['machine_id','leaf'], ['value'], {
    limit: SETTINGS_PAGE, where: `leaf='${roots}'`, join: 'LEFT JOIN machine_claims mc ON mc.machine_id=s.machine_id',
    fields: {
      member: 'mc.member_id',
      value: `CASE WHEN s.leaf='${roots}' AND json_valid(s.value) THEN
        CASE WHEN NOT EXISTS (SELECT key FROM (SELECT key FROM json_each(s.value) LIMIT ${MACHINE_SETTING_SPECS[roots].maxItems + 1})
          GROUP BY key HAVING count(*)>1) THEN s.value END END`,
    },
  }),
  project_remotes: selection(source.project_remotes, ['remote'], ['bound_by','project_id'], { fields: { member: 's.bound_by' } }),
} satisfies Record<EvidenceSource, ReturnType<typeof selection>>;

export interface Candidate { memberId: string; projectId: string }
export interface Placement extends Candidate { revision: number; hold: number | null }
interface Standing extends Placement { ordinal: number; revoker: string | null; seen: number }
const standing = read<[pairs: string], Standing>({
  name: 'placement.standing',
  sql: `SELECT j.key AS ordinal,m.id AS memberId,p.project_id AS projectId,m.membership_revision AS revision,
    m.revoked_at AS hold,m.revoked_by AS revoker,
    (EXISTS (SELECT 1 FROM project_membership_history h WHERE h.member_id=m.id AND h.project_id=p.project_id)
      OR EXISTS (SELECT 1 FROM project_memberships c WHERE c.member_id=m.id AND c.project_id=p.project_id)) AS seen
    FROM json_each(?1) j LEFT JOIN members m ON m.id=json_extract(j.value,'$.memberId')
    LEFT JOIN projects p ON p.project_id=json_extract(j.value,'$.projectId')`,
});

function assignments(value: string | null) {
  if (value === null) return null;
  const parsed: unknown = JSON.parse(value);
  const { effective, refusal } = resolveMachineSetting(roots, parsed);
  return refusal ? null : Object.values(effective as Record<string, string>).filter(Boolean);
}

export const evidence = { sources, standing, assignments };
