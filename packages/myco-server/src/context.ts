import type { MachineUpdateReport } from '@goondocks/myco-shared/member-protocol';
import type { WorkerPrincipal } from './core/worker-lease.js';
import type { RunnerAuth } from './auth/runners.js';
import type { OutboundFetch } from './core/adapters.js';
import type { RuntimeClaims } from './auth/tokens.js';
import type { HeldRun } from './db/runs/lifecycle.js';
import type { OwnerConfig } from './auth/owner/config.js';
import type { OwnerSession } from './auth/owner/cookie.js';
import type { Action, AuthorizationDeclaration, AuthorizationSubject, SubjectKind } from './auth/authorization.js';
import type { DashboardMember } from './auth/identity-link.js';
import type { ContextTimings } from './core/context-timing.js';
import type { InstalledAnswer } from '@goondocks/myco-shared/github-app-setup';

/** Context for a credential-free auth route: the owner configuration and outbound fetch, and deliberately no bindings. */
export interface AuthContext {
  deploymentId: string;
  config: OwnerConfig;
  fetchImpl: OutboundFetch;
  now: number;
  /** The request's own origin, the OAuth redirect URI is built from it so one deployment never redirects to another. */
  origin: string;
  /** GitHub's answer for one installation of this Deployment's App, read with the App's key; it reaches no storage. */
  githubInstallation: (installationId: number) => Promise<InstalledAnswer>;
}

/** Context for a dashboard session route: the verified session, the member its account is linked to, and the request. */
export interface OwnerContext {
  request: Request;
  session: OwnerSession;
  /** The member the session's GitHub account is linked to, admitted at the authority the route declares. Every session route but the two that link an account runs for a member. */
  member: DashboardMember;
  config: OwnerConfig;
  params: Record<string, string>;
  url: URL;
  now: number;
  /** Source identity established by the serving entry, never a caller-supplied body or header. */
  source: string;
}

export type Admitted<T> = T & { subject: Readonly<AuthorizationSubject> };

/** Context for the two routes that serve a signed-in account ahead of membership: `member` is null for an account no member is linked to. */
export type SessionContext = Omit<OwnerContext, 'member'> & { member: DashboardMember | null };

/** Context for a json route: the pipeline has read the body. `machineId` is the token's; the pipeline refuses a token without one before any handler runs. The token's lifetime and lineage travel with it for the refresh route. */
export interface RouteContext {
  contextTimings?: ContextTimings;
  projectId: string;
  /** The member the presented credential belongs to. */
  memberId: string;
  machineId: string;
  tokenId: string;
  expiresAt: number;
  lineageRoot: string;
  lineageStartedAt: number;
  /** The runtime binding the presented credential carries. A refresh hands it to the successor unchanged; nothing admits or refuses on it. */
  runtime: RuntimeClaims;
  body: string;
  bodyBytes: number;
  now: number;
  /** The member's send clock; absent on requests from older members. */
  sentAt?: number;
  /** The server clock at a runtime mutation. */
  clock?: () => number;
  /** The immutable attempt deadline resolved from a run credential. */
  runDeadline?: number;
  /** The request's own origin: where a runtime this request dispatches calls back to, so one Deployment never sends its runtime to another. */
  origin: string;
  /** Whether the request is a member's turn-end hook shipping its own session's transcript (`TURN_END_HEADER`). */
  turnEnd?: boolean;
  /** Machine contract support and the revision this member has durably cached. */
  machineSettingsFeature?: boolean;
  machineSettingsRevision?: string;
  machineSettingsOrder?: number;
  machineSettingsInvalidated?: boolean;
  machineUpdateReport?: MachineUpdateReport;
}

/** An authenticated member request with no default Project. */
export type UnboundMemberContext = Pick<RouteContext, 'memberId' | 'machineId' | 'tokenId' | 'body' | 'now' | 'machineSettingsFeature' | 'machineSettingsRevision' | 'machineSettingsOrder' | 'machineSettingsInvalidated' | 'machineUpdateReport'>;

/** A request answered on the presented credential alone: that credential, and the body. */
export type CredentialContext = Pick<RouteContext, 'memberId' | 'machineId' | 'tokenId' | 'expiresAt' | 'lineageRoot' | 'lineageStartedAt' | 'runtime' | 'body' | 'now' | 'clock' | 'machineSettingsFeature' | 'machineSettingsRevision' | 'machineSettingsOrder' | 'machineSettingsInvalidated' | 'machineUpdateReport'>;

/**
 * Context for a Deployment-scoped route: a worker's claim, lease and end.
 *
 * There is no `projectId`, and that absence is the point. A worker claims from
 * one queue across every Project the Deployment holds, so it can name no Project
 * ahead of the row it is given; the Project travels back in the answer, read off
 * the run the claim took. Nothing here resolves a Project into existence and
 * nothing is counted as a member's capture.
 */
export interface DeploymentContext {
  /** The executor the pipeline admitted: a legacy worker's administrator credential, or a runner's own. */
  worker: WorkerPrincipal;
  body: string;
  now: number;
  /** The server clock for lease checks after asynchronous work. */
  clock: () => number;
}

/** Context for a route only a runner reaches: the authenticated runner credential and the consumed body. */
export interface RunnerContext {
  auth: RunnerAuth;
  body: string;
  now: number;
  origin: string;
}

/** Context for a json route reached over a run's credential: the live run the credential dispatched, the run's own Project — the request's, whatever the header named — and the body the pipeline read. Nothing of a person travels here. */
export interface RunContext {
  projectId: string;
  run: HeldRun;
  tokenId: string;
  body: string;
  now: number;
  clock?: () => number;
}

/** Context for a route reached over an External Agent grant: the grant's Project, the grant, and the body the pipeline read. Nothing of a member travels here; the grant records what it found under its own name, and its volume is held by the limiter keyed on the grant and by the grant's expiry. */
export interface GrantContext {
  projectId: string;
  grantId: string;
  body: string;
  now: number;
}

/** Context for a stream route: the pipeline has not read the body; the handler streams it. */
export interface StreamContext {
  projectId: string;
  machineId: string;
  tokenId: string;
  now: number;
  /** The server clock, read at the moment of the call; `now` is the single reading taken at this request's admission. */
  clock: () => number;
  /** The declared body length; required on stream routes and bounded by the route's cap before the handler runs. */
  contentLength: number;
  /** Named captures of the route's path pattern. */
  params: Record<string, string>;
}

/** Decoders opt in to individual non-target values. */
export interface OperationFields {
  cursor?: string;
  limit?: number;
  status?: string;
  revision?: number;
}

type OperationData = string | number | boolean | null | readonly OperationData[] | { readonly [key: string]: OperationData | undefined };
export type OperationAnswer = Response | OperationData;

type ActionOf<D extends AuthorizationDeclaration> = D['action'] extends { actions: readonly (infer A extends Action)[] }
  ? A : Extract<D['action'], Action>;
type PublicSubject = Exclude<SubjectKind, 'internal'>;

export type OperationSubject<D extends AuthorizationDeclaration> = Extract<D['subjects'][number], PublicSubject>;

/** The handler sees only the selected operation and its result, never the subject's identity or a target argument. */
export type OperationPort<D extends AuthorizationDeclaration, K extends OperationSubject<D>, Answer extends OperationAnswer> = Readonly<{
  subject: K;
  source: D['source']['kind'];
  resource: D['resource'];
  resolver: D['resolver'];
  action: ActionOf<D>;
  result: () => Promise<Answer>;
}>;

export type OperationHandler<D extends AuthorizationDeclaration, K extends OperationSubject<D>,
  Fields extends keyof OperationFields, Answer extends OperationAnswer, Output extends OperationAnswer> =
  (input: Readonly<Pick<OperationFields, Fields>>, port: OperationPort<D, K, Answer>) => Promise<Output>;
