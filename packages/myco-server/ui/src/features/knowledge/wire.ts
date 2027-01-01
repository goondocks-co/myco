/**
 * The shapes the Knowledge pages read off the wire: a page of `GET /api/spores`
 * with its facets, one spore of `GET /api/projects/{p}/spores/{id}`, a page
 * of `GET /api/plans` and one plan of `GET /api/projects/{p}/plans/{planKey}`.
 *
 * The server's declarations (`core/spores.ts`, `read/plans.ts`) pull in the
 * server's runtime modules, which this dashboard's build does not carry, so the
 * shapes are declared here and held to the server's by
 * `tests/myco-server/wire-types/knowledge.ts`, which the tests typecheck
 * compiles. This file imports nothing, so that check can read it outside the
 * dashboard.
 */

/** The fields the stream and the article read of a spore. */
export interface SporeFields {
  id: string;
  sessionId: string | null;
  observationType: string;
  status: string;
  /** Moves with every change of status; a retirement or restore names the revision the page read. */
  revision: number;
  content: string;
  context: string | null;
  importance: number;
  filePath: string | null;
  tags: string | null;
  /** Carried by one spore's article only; no page shows either. */
  properties?: string | null;
  contentHash?: string | null;
  /** The run, member or access key that wrote it; null on a spore written before this was recorded. */
  author: string | null;
  /** What kind of writer `author` names: one of Myco's runs, a member, a spore imported from Myco 1.4, or an access key; null with no author. */
  authorKind?: 'run' | 'member' | 'imported' | 'grant' | null;
  /** The one line written for agents, when the writer gave one. */
  agentLine: string | null;
  createdAt: number;
  observedAt?: number | null;
  updatedAt: number | null;
  /** When its text was erased, and the member who erased it; null or absent on a spore that keeps its text. */
  erasedAt?: number | null;
  erasedBy?: string | null;
  /** How many spores Myco wrote it from; 0 for a spore saved as it is. */
  sources?: number;
}

/** A spore listed across Projects. */
export interface SporeStreamRow extends SporeFields {
  projectId: string;
}

/** How the spores the filters admit divide by type and by Project; each facet counts under every filter but its own. */
export interface SporeFacets {
  type: Record<string, number>;
  project: Record<string, number>;
}

/**
 * A page of `GET /api/spores`, continued by `cursor` while `hasMore`. `total` and, on the first page, the facets are the
 * counts Myco keeps; while it is still counting older spores the page says `counting: 'building'` and carries neither.
 */
export interface SporeStreamPage {
  readonly spores: readonly SporeStreamRow[];
  readonly cursor: string | null;
  readonly hasMore: boolean;
  readonly total?: number;
  readonly counting?: 'building';
  readonly maxPage: number;
  readonly facets?: SporeFacets;
  /** On the first page of one Project: its current spores Myco can match a prompt against, counted no further than the minimum, and that minimum. */
  readonly promptMemory?: { spores: number; minimum: number };
}

/** A spore's newest change of status: what moved it, who did, when, why when they said, and what took its place when something did. */
export interface SporeResolutionFields {
  action: string;
  author: string | null;
  authorKind: 'run' | 'member' | 'imported' | 'grant' | null;
  reason: string | null;
  newSporeId: string | null;
  createdAt: number;
}

/** One spore with its lineage both ways, as `GET /api/projects/{p}/spores/{id}` answers, and as a retirement or restore answers with the spore afterwards. */
export interface SporeArticleAnswer {
  spore: SporeFields & { sourceCreatedAt: number | null };
  /** The spores recorded as replacing this one, newest first. */
  supersededBy: string[];
  /** The spores this one replaced, newest first. */
  supersedes: string[];
  /** Its newest change of status, or null for a spore that never moved. */
  resolution: SporeResolutionFields | null;
  /** The name of the task whose run wrote it, or null when no run did or the run names no task Myco still serves. */
  authorTask: string | null;
}

/** The fields a plan list reads of a plan: its metadata, a preview of its opening and its progress, never its body. */
export interface PlanListFields {
  planKey: string;
  sessionId: string;
  promptId: string | null;
  title: string | null;
  status: string;
  originPath: string | null;
  /** The opening of the plan's body; null for a body stored apart, or while Myco is still reading it. */
  preview: string | null;
  /** `checked/total` over the plan's task list, `N/A` when it has none, or null while Myco is still counting it. */
  progress: string | null;
  /** The member behind its last status change; null when a capture wrote last. */
  updatedBy: string | null;
  /** The later plan that carries an abandoned plan's work on, with its title; null for every other plan. */
  supersededBy?: { planKey: string; title: string | null } | null;
  createdAt: number;
  updatedAt: number;
  tags: string[];
}

/** How a finished plan was resolved: what landed or why it stopped, and when. Null for a plan still being worked. */
export interface PlanResolution {
  note: string | null;
  resolvedAt: number | null;
}

/** The fields a plan's page reads: the listed fields and its body, or the stored object holding it. */
export interface PlanFields extends PlanListFields {
  content: string | null;
  blobKey: string | null;
  resolution?: PlanResolution | null;
}

/** A plan listed across Projects. */
export interface PlanBoardRow extends PlanListFields {
  projectId: string;
}

/** A page of `GET /api/plans`. The first page (no cursor) carries how many plans of each status there are, or `counting` while Myco still counts them. */
export interface PlanBoardPage {
  readonly plans: readonly PlanBoardRow[];
  readonly cursor: string | null;
  readonly hasMore: boolean;
  readonly totals?: Readonly<Record<string, number>>;
  readonly counting?: 'building';
}

/** `GET /api/projects/{p}/plans/{planKey}`: one plan with its tags. */
export interface PlanPageAnswer {
  plan: PlanFields;
  projectId: string;
}

/** A page of `GET /api/projects/{p}/plans`. */
export interface ProjectPlanPage {
  readonly plans: readonly PlanListFields[];
  readonly cursor: string | null;
  readonly hasMore: boolean;
}

/** The Project's repository map as the Deployment stores it: the rendered markdown and the commit it was read from. */
export interface CanopyMapRow {
  revision: string;
  content: string;
  repository: { url: string; branch: string; commit: string };
  sourceRunId: string;
  generatedAt: number;
}

export interface SporeRow {
  id: string;
  agentId: string;
  sessionId: string | null;
  sourceCreatedAt?: number | null;
  observationType: string;
  status: string;
  content: string;
  /** The one line written for agents, when the writer gave one. */
  agentLine?: string | null;
  context: string | null;
  importance: number;
  filePath: string | null;
  tags: string | null;
  contentHash: string | null;
  properties: string | null;
  createdAt: number;
  updatedAt: number | null;
  erasedAt?: number | null;
}

export interface SporesResponse {
  spores: SporeRow[];
  /** Continues after this page's last spore; null when none follows. */
  cursor: string | null;
  hasMore: boolean;
  /** How many spores the filters match, from the counts Myco keeps; absent while it is still counting older spores. */
  total?: number;
  counting?: 'building';
  maxPage: number;
}
