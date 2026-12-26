import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { joinRefusal } from '@goondocks/myco-shared/member-protocol';
import { refusalFinal, REFUSAL_SUBJECT as refusalSubject, type RefusalSubject } from '@goondocks/myco-shared/refusal-subject';
/**
 * Member-side constants: the protocol the member speaks, the classification
 * codes it acts on, its time budgets, and its spool retention. A leaf — the
 * values the server side shares (`MEMBER_PROTOCOL`, `MEMBER_CODES`, the
 * payload ceilings) are pinned against the worker by cross-package tests.
 */

export { MEMBER_TOKEN_REFRESH_WINDOW_MS, LINEAGE_REPLAYED_CODE, MEMBER_PROTOCOL, PROTOCOL_HEADER, PROJECT_HEADER, memberHeaders, deploymentScopedHeaders } from '@goondocks/myco-shared/member-protocol';

/**
 * Codes a server built before this member may still answer and this build's
 * server never does. `quota`: a server before #1416 refused capture past a
 * credential's lifetime byte ceiling; the member parks on it, and the parked
 * capture drains once the Deployment is updated.
 */
export const RETIRED_SERVER_CODES = ['quota', 'route_retired', 'project_mismatch'] as const;

/**
 * Every stable `code` a server answer can carry: the worker's refusal
 * classifiers, the 503 `unavailable` code, and the retired codes an older
 * server may still answer. The member classifies on these and never on
 * `reason` text.
 */
export const MEMBER_CODES = [
  ...RETIRED_SERVER_CODES,
  'refused', 'parse', 'body_cap', 'blob_cap', 'plan_cap', 'content_length', 'media_type', 'digest_mismatch', 'empty_body',
  'blob_absent', 'project_header', 'no_project', 'repository_held', 'offset_gap', 'offset_overlap', 'identity_mismatch', 'no_machine_identity', 'blob_length_mismatch',
  'unknown_kind', 'unknown_field', 'id_grammar', 'clock_skew', 'event_id_conflict', 'projection_conflict',
  'refresh_too_early', 'lineage_expired', 'stale', 'non_rotating', 'link_requires_admin',
  ...joinRefusal.values,
  'project_archived',
  'run_scope', 'no_run',
  // #1147 — transcript-first ingest
  'session_tombstoned', 'transcript_replaced', 'record_identity_scheme_unsupported',
  // #1151 — worker mode
  'not_admin',
  // #1148 — bounded import
  'import_disabled',
  // a field outside its declared shape or bound
  'invalid_field',
  // A run field outside the retained channel.
  'field_retired',
  // a change to a spore an administrator erased
  'spore_erased',
  'unavailable',
] as const;
export type MemberCode = (typeof MEMBER_CODES)[number];


/** Why a credential's rotation became terminal: `replayed` for a lineage the Deployment revoked on replay, `refused` for any other final answer. */
export type RefreshTerminalReason = 'replayed' | 'refused' | 'unauthorized';

/** Whether a value is one of the codes above. A code read back from disk is a string until this says otherwise. */
export function isMemberCode(value: unknown): value is MemberCode {
  return typeof value === 'string' && (MEMBER_CODES as readonly string[]).includes(value);
}

/** What each code judges, over the table the server says a refusal's finality by: a code the server adds is classified there before this compiles. */
export const REFUSAL_SUBJECT: Readonly<Record<MemberCode, RefusalSubject>> = refusalSubject;

/** Whether a refusal is final for the bytes it refused: by its code, or, for a code this build does not know, by what the server said of it. */
export const refusalPermanent = ({ code, final }: { code: MemberCode; final?: boolean }): boolean => final ?? refusalFinal(code);

/** Codes that re-slice a transcript from the server's held size instead of refusing. */
export const RESLICE_CODES: readonly MemberCode[] = ['offset_gap', 'offset_overlap'];
/** The code that parks the spool: a server built before #1416 refusing the token for its write quota. This build's server never answers it — capture is not refused for volume — so the parked capture drains on the next pass against it. */
export const PARKED_CODE: MemberCode = 'quota';

/** Fixed namespace for every UUIDv5 the member derives (subagent ids, plan keys, queued-prompt ids). */
export const MEMBER_ID_NAMESPACE = '6f0b1f8e-2c3a-4d5e-9a7b-8c1d2e3f4a5b';

/** Text at or under this many UTF-8 bytes travels inline; above it travels as a blob. Under the server payload cap. */
export const MEMBER_INLINE_TEXT_MAX_BYTES = 196_608;
/** A transcript is shipped in segments of at most this many bytes. Under the server blob cap. */
export const TRANSCRIPT_SLICE_BYTES = 8 * 1024 * 1024;
/** A send of at most this many bytes that times out says the Deployment is out of reach; a larger one, that it was too much for the connection. */
export const SEND_FLOOR_BYTES = 256 * 1024;
/**
 * Bytes of a transcript the head digest covers (#1148).
 *
 * A FIXED prefix, never the whole file: a digest over "what is there so far"
 * changes every time the file grows, and the Deployment would read ordinary
 * appending as the file having been replaced. A transcript shorter than this
 * therefore has no head digest yet, and the integrity gate stays inert for it
 * until it reaches this length — the same inertness the gate already has for a
 * transcript whose member never sent the field.
 */
export const TRANSCRIPT_HEAD_HASH_BYTES = 4096;

export { isProjectId } from '@goondocks/myco-shared/member-protocol';

/** Shape of every member token the server mints (32 random bytes as unpadded base64url). */
export const MEMBER_TOKEN_PATTERN = MYCO_TOKENS.member.pattern;

/**
 * The path a join link carries, and the shape of the invitation key in its
 * fragment. Both must match what the Deployment mints — a member that admitted a
 * shape the server refuses would spend a person's invitation on a request no
 * Deployment can answer — so `tests/member/protocol-pins.test.ts` holds each
 * against the worker's own export.
 */
export const JOIN_PATH = '/join';
export { ENROLLMENT_KEY_PATTERN } from '@goondocks/myco-shared/member-protocol';

/** The one variable a sandbox needs: a join link, carrying the Deployment and its invitation together. */
export const ENV_JOIN_CODE = 'MYCO_JOIN_CODE';

/** How often the `route_missing` refresh diagnostic repeats on stderr. */
export const ROUTE_MISSING_NOTICE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Milliseconds a hook keeps back from its declared harness timeout. */
export const HOOK_BUDGET_MARGIN_MS = 1_000;
/** Ceiling on the per-request connect timeout. */
export const CONNECT_TIMEOUT_CAP_MS = 2_000;
/** The timeout assumed for a harness event whose template declares none. */
export const MEMBER_DEFAULT_HOOK_TIMEOUT_MS = 5_000;
/** Per-request timeout when no harness budget applies (`myco member drain`). */
export const UNBOUNDED_REQUEST_TIMEOUT_MS = 60_000;
/** Harness events the member registers; PreToolUse is never among them. */
export const NEVER_DRAINS_HOOK = 'pre-tool-use';

/** Where a hook's credential comes from. Declared by the emitted hook command, never inferred from the environment. */
export type CredentialSource = 'registry' | 'env';
export const CREDENTIAL_SOURCES: readonly CredentialSource[] = ['registry', 'env'];
/** The flag every emitted member hook command carries. */
export const CREDENTIAL_FLAG = '--credential';
/** The flag a headers helper names its expected Deployment with; it prints nothing for a membership on any other. */
export const SERVER_FLAG = '--server';
/** The hook name in a rendered hook command (`… hook session-start --symbiont x`). */
export const HOOK_COMMAND_PATTERN = /\bhook\s+([a-z][a-z-]*)/;
/** The myco hook a rendered command runs, or null when it runs none. */
export function hookNameInCommand(command: string): string | null {
  return HOOK_COMMAND_PATTERN.exec(command)?.[1] ?? null;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
/**
 * A fully delivered session's state file untouched for this long is pruned
 * after a drain that delivered everything. The state holds the transcript
 * pointer and the served-block receipts of a session nothing has written to
 * in weeks; a session that does resume past it re-ships from the offset the
 * Deployment reports, is served its block once more, and counts its
 * compactions from one again, so the block after its next compaction is
 * served as a first.
 */
export const MEMBER_SESSION_STATE_RETENTION_MS = 14 * MS_PER_DAY;
/**
 * A plugin-written transcript older than this is deleted.
 *
 * These are the only transcripts the member owns: a harness writes and ages
 * its own, and a store a manifest declares `retention: harness` is never
 * touched here. The window bounds how far back an import can reach for the
 * agents whose store Myco writes.
 */
export const MEMBER_TRANSCRIPT_RETENTION_MS = 30 * MS_PER_DAY;
/** Ceiling on the per-project refusal diagnostic log. */
export const REFUSED_LOG_MAX_BYTES = 1024 * 1024;

/** How long a session's spooled events, or its transcripts, wait after a transient refusal before a backlog walk sends them again, doubling to the cap. */
export const REFUSAL_RETRY_INITIAL_MS = 5 * 60 * 1000;
export const REFUSAL_RETRY_MAX_MS = 6 * 60 * 60 * 1000;
/** An unclassified refusal of one spooled record is final for that record once it has been refused this long and its wait has reached `REFUSAL_RETRY_MAX_MS`. */
export const UNCLASSIFIED_REFUSAL_HOLD_HOURS = 72;
export const UNCLASSIFIED_REFUSAL_HOLD_MS = UNCLASSIFIED_REFUSAL_HOLD_HOURS * 60 * 60 * 1000;
/** How long a refresh the Deployment refused for want of a Project waits before a membership with none bound asks again. */
export const REFRESH_NO_PROJECT_BACKOFF_MS = 60 * 60 * 1000;
/** How often a build may ask once more about a terminal refusal another build recorded. */
export const TERMINAL_RETRY_INTERVAL_MS = 24 * 60 * 60 * 1000;
/**
 * The least time between two sends of a session's transcripts while a turn runs. The Deployment reads ten minutes
 * without new bytes as a session gone idle, so this stays well under that.
 */
export const TRANSCRIPT_SEND_INTERVAL_MS = 5 * 60 * 1000;
/** Offline latch backoff: first probe delay, doubling up to the ceiling. */
export const OFFLINE_BACKOFF_INITIAL_MS = 30_000;
/** How soon a helper looks again at work another process held when it came to it: that process may end before it is done. */
export const CONTENDED_RETRY_MS = 30_000;
export const OFFLINE_BACKOFF_MAX_MS = 10 * 60 * 1000;

/** Modes for everything the member writes under `<MYCO_HOME>/member/`. */
export const MEMBER_DIR_MODE = 0o700;
export const MEMBER_FILE_MODE = 0o600;
