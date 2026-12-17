import type { OwnerConfig } from './auth/owner/config.js';
import type { OwnerSession } from './auth/owner/cookie.js';
import type { Action, AuthorizationDeclaration, AuthorizationSubject, SubjectKind } from './auth/authorization.js';
import type { DashboardMember } from './auth/identity-link.js';

/** Context for a dashboard session route: the verified session, the member its account is linked to, and the request. */
export interface OwnerContext {
  request: Request;
  session: OwnerSession;
  /** The member the session's GitHub account is linked to, admitted at the authority the route declares. */
  member: DashboardMember;
  config: OwnerConfig;
  params: Record<string, string>;
  url: URL;
  now: number;
  /** Source identity established by the serving entry, never a caller-supplied body or header. */
  source: string;
}

export type Admitted<T> = T & { subject: Readonly<AuthorizationSubject> };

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
