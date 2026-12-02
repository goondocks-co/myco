import type { ProjectionName } from './projections/catchup.js';

export type OwnedRestorerName = 'agentState' | 'runBody' | 'attempt' | 'extractionAck' | 'transcriptSegment' | 'sessionArtifact' | 'transcript';
export type BeforeWriteName = 'tagsOfPlans' | 'promptsLeaveSpores' | 'eventRefPromptsLeaveSpores' | 'servedItemsOfReceipts' | 'eventOmissions';
export type ObjectFamilyName = 'blob' | 'backup' | 'vectorPage' | 'restoreUpload' | 'contactExport' | 'recoveryStaging';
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
  | { kind: 'through'; parent: string; join: Readonly<Record<string, string>> }; // child column → parent column; the parent is session-owned

export type Scope =
  | { kind: 'deployment' }
  | { kind: 'project' }
  | { kind: 'session'; route: SessionRoute; runRetirement?: 'child' }
  /** A run's evidence: `retire: 'child'` rows go when run retention retires the run; 'body' rows release through the body path. */
  | { kind: 'run'; retire: 'child' | 'body' | 'keep' };

/** An edge SQL does not enforce: a join, a JSON field or a namespace/record id naming another table's row. */
export interface LogicalParent {
  parent: string;
  join: Readonly<Record<string, string>>;
  where?: Readonly<Record<string, string>>;
  /** The export's capture closure refuses a snapshot holding a row without this parent (today `SESSION_CHILDREN` and the segment check). */
  capture?: true;
}

/** A column naming a stored object. `held: 'row'` holds the object itself; `'proof'` holds it through `registered_content_proofs`. */
export interface ObjectReference {
  column: string;
  family: ObjectFamilyName;
  held: 'row' | 'proof';
  /** First snapshot schema whose table must hold this reference. */
  sinceSchema: number;
  /** For the raw event log: the event kinds whose retained row holds the object. */
  kinds?: readonly string[];
  /** A missing object is reported by recovery rather than refused. */
  onMissing?: 'report';
  /** An import refuses a row whose object is not registered at the destination. */
  importRequires?: true;
}

/** Where a derived table's rows come from. A rebuild disposition is judged against these inputs. */
export interface Derivation {
  inputs: readonly string[];
  by: { kind: 'trigger' } | { kind: 'catchup'; projection: ProjectionName } | { kind: 'writer'; name: string } | { kind: 'conversion' };
}

// Recovery
export type RecoveryStep =
  | 'carriedState' | 'forkTenant' | 'objectLifecycle' | 'orphanAudit' | 'restoreGeneration'
  | 'embeddingReset' | 'nativeVectorPages' | 'recoveredSwitch' | 'newCredentials';
export interface RecoveryTransform {
  step: RecoveryStep;
  effect: 'clear' | 'expire' | 'revoke' | 'fail' | 'rotate' | 'rename' | 'reset' | 'hold' | 'discard';
  modes: readonly ('replacement' | 'fork')[];
  stores?: readonly StoreShape[];          // absent: both
  when?: 'newCredentials' | 'rebuildEmbeddings';
}
export type RecoveryCheck = 'archiveLocator' | 'contentProof' | 'packClosure';
export interface RecoveryDisposition {
  /** Absent: the copy is kept as it is. */
  transforms?: readonly RecoveryTransform[];
  checks?: readonly RecoveryCheck[];
}

// Export and additive import
export interface ExportApply {
  write: 'insert' | 'emptyOnly' | 'session' | 'document' | 'pack' | 'registered' | 'ownership' | { owned: OwnedRestorerName };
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
export type SessionDeletionAction =
  /** Paged and removed in its own phase; the order is `SESSION_DELETION_ORDER`. The route is the table's scope route. */
  | { kind: 'phase'; key: readonly string[]; before?: BeforeWriteName; generation?: string; pageOrder?: string }
  /** Removed in the commit of another table's page, through a declared edge. */
  | { kind: 'withParent'; parent: string; join: Readonly<Record<string, string>>; where?: Readonly<Record<string, string>>; write: BeforeWriteName }
  /** Columns set to null (or a mask) on surviving rows. */
  | { kind: 'redact'; columns: Readonly<Record<string, null | 0 | 1>>; at: 'acceptance' | { with: BeforeWriteName } }
  /** Maintained by triggers on the tables it follows; verified by those tables' phases. */
  | { kind: 'trigger'; follows: readonly string[] }
  /** Reconciled later by a named job; the deletion's completion makes no claim about it. */
  | { kind: 'async'; job: string }
  | { kind: 'keep'; reason: string }
  /** No decision yet: today's behaviour stands and the owner list names the question. Ratchet-listed. */
  | { kind: 'unresolved'; today: 'keep' | 'indirect'; question: string };
export type SessionDeletion = { kind: 'none' } | { kind: 'actions'; actions: readonly [SessionDeletionAction, ...SessionDeletionAction[]] };


export interface TableDeclaration {
  table: string;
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
  export: ExportDisposition;
  sessionDeletion: SessionDeletion;
}

/** A table a numbered step dropped, and what an artifact naming it gets. */
export interface RetiredTableName { table: string; retiredAt: number; artifact: 'refuse' | 'skip' | 'report' }

export interface ObjectFamily {
  family: ObjectFamilyName;
  owner: string;                       // the module that writes and releases it
  prefix: string;                      // physical key prefix in the bucket or blob directory
  /** Where its registrations live; null for families with no registry rows. */
  registry: { table: string; key: readonly string[]; digest?: string; size?: string } | null;
  /** Who keeps an object alive: the declared table references, or the registry row itself. */
  heldBy: 'references' | 'registry' | 'producer';
  recovery: { kind: 'carry'; verify: 'sha256' | 'sha256WhenPresent' | 'size' } | { kind: 'rebuild'; by: RecoveryStep; reason: string } | { kind: 'discard'; reason: string; resets: readonly string[] };
  export: { kind: 'notCarried'; reason: string } | { kind: 'requiresRegistered' };
  rewind: { kind: 'journaled' } | { kind: 'unheld'; reason: string };
}
