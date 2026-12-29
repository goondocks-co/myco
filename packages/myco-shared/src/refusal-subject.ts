/** What each refusal of a member's request judges, for the server that answers it and the machine that reads it. */
/**
 * What a refusal judges: the record itself (its bytes, its shape, its ids, or a row the Deployment already holds under
 * them); the session it belongs to; what the Deployment holds or allows at the moment; the credential presenting it;
 * the member's clock; the server's version; or nothing the code names.
 */
export type RefusalSubject = 'record' | 'session' | 'deployment' | 'credential' | 'clock' | 'server-version' | 'unclassified';

/** What every code a server answers, or an earlier server answered, judges. */
export const REFUSAL_SUBJECT = {
  body_cap: 'record', blob_cap: 'record', plan_cap: 'record', digest_mismatch: 'record', media_type: 'record', blob_length_mismatch: 'record',
  parse: 'record', id_grammar: 'record', invalid_field: 'record', event_id_conflict: 'record', projection_conflict: 'record', identity_mismatch: 'record',
  stale: 'record', spore_erased: 'record', session_tombstoned: 'session',
  project_header: 'deployment', no_project: 'deployment', repository_held: 'deployment', project_archived: 'deployment', blob_absent: 'deployment', offset_gap: 'deployment', offset_overlap: 'deployment',
  transcript_replaced: 'deployment', import_disabled: 'deployment', content_length: 'deployment', empty_body: 'deployment', unavailable: 'deployment',
  link_requires_admin: 'deployment',
  quota: 'credential', no_machine_identity: 'credential', refresh_too_early: 'credential', lineage_expired: 'credential', non_rotating: 'credential',
  enrollment_unknown: 'credential', enrollment_used: 'credential', enrollment_expired: 'credential', enrollment_revoked: 'credential',
  identity_claimed: 'credential', enrollment_no_project: 'credential', sharing_unaccepted: 'credential', sharing_changed: 'credential', run_scope: 'credential', no_run: 'credential',
  project_mismatch: 'credential', not_admin: 'credential',
  clock_skew: 'clock',
  record_identity_scheme_unsupported: 'server-version',
  unknown_kind: 'server-version', unknown_field: 'server-version', route_retired: 'server-version', field_retired: 'server-version',
  refused: 'unclassified',
} as const satisfies Readonly<Record<string, RefusalSubject>>;

/**
 * Whether a refusal with `code` is final for the bytes it refused: one of the record or its session is repeated for the
 * same bytes whenever they are sent, and any other may be accepted later. A server answers it as `final` beside the
 * code, for a member that does not know the code.
 */
export const refusalFinal = (code: keyof typeof REFUSAL_SUBJECT): boolean => REFUSAL_SUBJECT[code] === 'record' || REFUSAL_SUBJECT[code] === 'session';
