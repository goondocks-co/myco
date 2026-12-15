import type { ProjectionName } from './projections/catchup.js';
import type { SessionDeletionTable } from './table-declarations.js';

export type OwnedRestorerName = 'agentState' | 'runBody' | 'attempt' | 'extractionAck' | 'transcriptSegment' | 'sessionArtifact' | 'transcript' | 'projectRemote' | 'membership';
export type BeforeWriteName = 'tagsOfPlans' | 'promptsLeaveSpores' | 'eventRefPromptsLeaveSpores' | 'servedItemsOfReceipts' | 'eventOmissions' | 'eventRawResources';
export type RoundTripCaseName = never;

/** The two store shapes a Deployment runs on. */
export type StoreShape = 'native' | 'hosted';

/** How the table exists in a store. */
export type TableStorage =
  | { kind: 'ordinary' }
  /** Created at runtime by its platform writer, on the named shapes only. */
  | { kind: 'lazy'; stores: readonly StoreShape[]; createdBy: string }
  /** An external-content FTS5 table: its shadows belong to this declaration and to no other. */
  | { kind: 'fts5'; content: string; shadows: readonly string[] };

/** What the rows are: facts only this table holds, a function of other tables, or state bound to this store. */
export type Nature = 'primary' | 'derived' | 'local';

/** How a row belongs to a session. */
export type SessionRoute =
  | { kind: 'column' } // r.session_id = the session
  | {
    kind: 'through';
    parent: string;
    join: Readonly<Record<string, string>>; // child column → parent column; the parent is session-owned
    /** The child stores the parent's session_id, which also identifies it in portable artifacts. */
    storedSessionId?: true;
    /** Two ascending parent index columns for paging a child with the same key as its parent. */
    pageBy?: readonly [column: string, tie: string];
  };

export type Scope =
  | { kind: 'deployment' }
  | { kind: 'project' }
  | { kind: 'session'; route: SessionRoute; runRetirement?: 'child' }
  /** A run's evidence: `retire: 'child'` rows go when run retention retires the run; 'body' rows release through the body path. */
  | { kind: 'run'; retire: 'child' | 'body' | 'keep' };

export function hasStoredSessionId(scope: Scope): boolean {
  return scope.kind === 'session' && (scope.route.kind === 'column' || scope.route.storedSessionId === true);
}

/** An edge SQL does not enforce: a join, a JSON field or a namespace/record id naming another table's row. */
interface LogicalJoin {
  join: Readonly<Record<string, string>>;
  where?: Readonly<Record<string, string>>;
  /** Drop this row from a portable snapshot or import when a matching parent belongs to a tombstoned session. */
  tombstoneFilter?: true;
}

export type LogicalParent = LogicalJoin & (
  /** The order in which export refuses missing capture parents. */
  | { parent: 'sessions' | 'transcripts'; capture: number }
  | { parent: string; capture?: never }
);

type BlobHolder = {
  /** First snapshot schema whose table must hold this reference. */
  sinceSchema: number;
} & (
  /** Columns and order come from the capture kind catalogue. */
  | { held: 'row'; source: 'captureProjection' }
  | {
    held: 'row'; column: string; source?: 'captureLog';
    /** The order of the holder check after the capture projections. */
    order: number;
    /** A missing object is reported by recovery. */
    onMissing?: 'report';
  }
  /** The bytes are held through a registered content proof. */
  | { held: 'proof'; column: string; importRequires?: true }
);

/** How a table names a Project blob, including lookups that do not keep bytes alive. */
export type ObjectReference = { family: 'blob' } & (BlobHolder | { held: 'none'; column: string; reason: string });

/** Where a derived table's rows come from. A rebuild disposition is judged against these inputs. */
export interface Derivation {
  inputs: readonly string[];
  by: { kind: 'trigger' } | { kind: 'catchup'; projection: ProjectionName } | { kind: 'writer'; name: string } | { kind: 'conversion' };
}

// Recovery
/** The ordered, uniform writes generated from table declarations during recovery. */
export type OrderedRecoveryWrite =
  | { step: 'carriedState'; effect: 'clear'; order: number }
  | { step: 'forkTenant'; effect: 'revoke'; order: number }
  | { step: 'objectLifecycle'; effect: 'clear'; order: number; statement: `storage.reset${string}` };

type NamedRecoveryWrite =
  | { step: 'carriedState'; effect: 'expire' | 'release' }
  | { step: 'forkTenant'; effect: 'fail' | 'rotate' | 'reconcile' | 'expire' }
  | { step: 'objectLifecycle' | 'orphanAudit'; effect: 'reset' }
  | { step: 'embeddingReset'; effect: 'clear' | 'reset' | 'reconcile' }
  | { step: 'restoreGeneration'; effect: 'rename' }
  | { step: 'nativeVectorPages'; effect: 'clear' | 'reset' | 'reconcile' }
  | { step: 'recoveredSwitch'; effect: 'hold' }
  | { step: 'newCredentials'; effect: 'discard' | 'reconcile' };

export type RecoveryTransform = (OrderedRecoveryWrite | NamedRecoveryWrite) & {
  modes: readonly ('replacement' | 'fork')[];
  stores?: readonly StoreShape[];          // absent: both
  when?: 'newCredentials' | 'rebuildEmbeddings';
};
export type RecoveryStep = RecoveryTransform['step'];
export type RecoveryCheck = 'archiveLocator' | 'contentProof' | 'packClosure';
export interface RecoveryDisposition {
  /** Absent: the copy is kept as it is. */
  transforms?: readonly RecoveryTransform[];
  checks?: readonly RecoveryCheck[];
}

// Export and additive import
export interface ExportApply {
  write: 'insert' | 'emptyOnly' | 'session' | 'document' | 'pack' | 'registered' | 'ownership' | 'runRetirement' | { owned: OwnedRestorerName };
  foreignAuthority?: true;   // a foreign-lineage import inserts the row revoked
  paced?: true;              // one row per batch
  uncounted?: true;          // the import never inserts it; its count is decided without writing
  runRetention?: true;       // left out with its run when the run's bodies are no longer registered
}
type ExportBase = { /** A document conversion clears this table before rebuilding the session. */ conversion?: 'clear' };
export type ExportDisposition<CaseName extends string = RoundTripCaseName> = ExportBase & (
  | { kind: 'carry'; apply: ExportApply }
  /** Rebuilt at the destination from `derivation`; the named round-trip case proves the rebuild equal. */
  | { kind: 'rebuild'; roundTrip: CaseName }
  /** Rebuilt at the destination with no equality proof; `loss` is what the import outcome says, null when none is known. Allowance-listed. */
  | { kind: 'approximate'; loss: string | null; evidence?: CaseName }
  /** This store's own state: the destination's lifecycle writes it. */
  | { kind: 'destination'; reason: string; loss?: string }
  /** Primary data the export does not carry; the import outcome says so. */
  | { kind: 'notCarried'; loss: string }
);

// Session deletion
export interface SessionReference {
  column: string;
  path?: string;
  /** A stored subject can embed the session after a fixed namespace prefix. */
  prefix?: string;
  where?: Readonly<Record<string, readonly string[]>>;
}

export interface PagedSessionRedaction {
  kind: 'redactReferences';
  reference: SessionReference;
  /** Clear these fields alongside the matched reference. */
  also?: readonly { column: string; path?: string }[];
}

export type SessionDeletionAction =
  /** Paged and removed in its own phase; the order is `SESSION_DELETION_ORDER`. The route is the table's scope route. */
  | { kind: 'phase'; key: readonly string[]; before?: BeforeWriteName | readonly BeforeWriteName[]; generation?: string; pageOrder?: string }
  /** Removed in the commit of another table's page, through a declared edge. */
  | { kind: 'withParent'; parent: string; join: Readonly<Record<string, string>>; where?: Readonly<Record<string, string>>; write: BeforeWriteName }
  /** Columns set to null (or a mask) on surviving rows. */
  | { kind: 'redact'; columns: Readonly<Record<string, null | 0 | 1>>; at: 'acceptance' | { with: BeforeWriteName } }
  | PagedSessionRedaction
  | { kind: 'redactPlanAssignments' }
  | { kind: 'redactDedicatedRunReports' }
  | { kind: 'removeReferences'; references: readonly SessionReference[] }
  /** Maintained by triggers on the listed source tables. */
  | { kind: 'trigger'; follows: readonly string[] }
  /** Reconciled later by a named job; the deletion's completion makes no claim about it. */
  | { kind: 'async'; job: string }
  | { kind: 'keep'; reason: string }
  /** No decision yet: today's behaviour stands and the owner list names the question. Ratchet-listed. */
  | { kind: 'unresolved'; today: 'keep' | 'indirect'; question: string };
export type SessionDeletion = { kind: 'none' } | { kind: 'actions'; actions: readonly [SessionDeletionAction, ...SessionDeletionAction[]] };


export type TableDeclaration = {
  /** The module that owns the table's writes, relative to `packages/myco-server/src/`. */
  owner: string;
  /** Primary key columns in key order; the gate holds them equal to `pragma_table_info`. */
  key: readonly string[];
  storage?: TableStorage;                     // absent: ordinary
  nature: Nature;
  scope: Scope;
  /** Every other column naming a session (`*_session_id`, `session_ref`, `title_session`), with how deletion treats it. */
  sessionReferences?: readonly { column: string; handled: SessionDeletionAction }[];
  parents?: readonly LogicalParent[];
  objects?: readonly ObjectReference[];
  derivation?: Derivation;                    // required when nature is 'derived'
  recovery?: RecoveryDisposition;
  sessionDeletion: SessionDeletion;
} & (
  | { table: SessionDeletionTable; scope: Extract<Scope, { kind: 'session' }> & { route: { kind: 'column' } }; export: ExportDisposition }
  | { table: string; export: ExportDisposition & { conversion?: never } }
);

/** A table a numbered step dropped, and what an artifact naming it gets. */
export interface RetiredTableName { table: string; retiredAt: number; artifact: 'refuse' | 'skip' | 'report' }
