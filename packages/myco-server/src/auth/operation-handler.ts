import type { OperationAnswer, OperationFields, OperationHandler, OperationPort, OperationSubject } from '../context.js';
import type { RelationalStore } from '../core/adapters.js';
import type { DecisionRefusal } from './member-write-store.js';
import { badRequest } from '../api/scope.js';
import { admittedFor, authorizedMemberStore, validOperation, type AuthorizationDeclaration, type Authorized, type ProjectSet, type ReadScope } from './authorization.js';

type Scope = Authorized['scope'];
type ScopeFor<D extends AuthorizationDeclaration, K extends OperationSubject<D>> =
  D['source']['kind'] extends 'set' ? ProjectSet :
  K extends 'run' ? Extract<Scope, { kind: 'heldRun' }> :
  D['source'] extends { parameter: 'keyId' } ? { readonly kind: 'server' } :
  D['source']['kind'] extends 'path' | 'query' | 'argumentThenHeader' ? ReadScope :
  D['source'] extends { kind: 'header'; operation: 'existing' } | { kind: 'body'; operation: 'dispatch' } ? ReadScope :
  D['source']['kind'] extends 'header' ? ReadScope | Extract<Scope, { kind: 'register' }> :
  D['source']['kind'] extends 'oneOrServer' | 'body' ? ReadScope | { readonly kind: 'server' | 'none' } :
  D['source'] extends { target: 'bootstrapHeader' } ? { readonly kind: 'self' } | Extract<Scope, { kind: 'register' }> :
  Scope & { readonly kind: D['source']['kind'] };

type Field = keyof OperationFields;
const fields: Record<Field, 'string' | 'number'> = {
  cursor: 'string', limit: 'number', status: 'string', revision: 'number',
};

function select<F extends Field>(keys: readonly F[], data: Pick<OperationFields, F>) {
  const values = {} as Pick<OperationFields, F>;
  for (const key of keys) {
    if (!Object.hasOwn(fields, key)) throw new Error('Unknown operation field');
    const value = data[key];
    if (value === undefined) continue;
    if (typeof value !== fields[key]) throw new Error('Invalid decoded field');
    values[key] = value;
  }
  return Object.freeze(values);
}

type MemberDeclaration = AuthorizationDeclaration & { transport: 'http' };
type MemberOf<D extends MemberDeclaration> = OperationSubject<D> & 'member';
type Factory<D extends MemberDeclaration, K extends MemberOf<D>, F extends Field, Answer extends OperationAnswer> =
  (db: RelationalStore, scope: ScopeFor<D, K>, memberId: string) => (input: Readonly<Pick<OperationFields, F>>) => Promise<Answer>;

const issuer = Symbol();

class RegisteredOperation<D extends MemberDeclaration, Output extends OperationAnswer> {
  readonly #serve: (db: RelationalStore, decision: Authorized, memberId: string, decoded: OperationFields) => Promise<Output>;

  constructor(key: typeof issuer, readonly declaration: D, readonly subject: 'member', readonly keys: readonly Field[],
    serve: (db: RelationalStore, decision: Authorized, memberId: string, decoded: OperationFields) => Promise<Output>) {
    if (key !== issuer) throw new Error('Invalid operation issuer');
    this.#serve = serve;
    Object.freeze(this);
  }

  async invoke(decision: Authorized, decoded: OperationFields, clock: () => number, onRefused?: (error: DecisionRefusal) => void): Promise<Output> {
    if (!admittedFor(decision, this.declaration) || decision.subject.kind !== this.subject || !decision.subject.memberId)
      throw new Error('Wrong operation admission');
    const db = authorizedMemberStore(decision, clock, onRefused);
    return this.#serve(db, decision, decision.subject.memberId, decoded);
  }

  static registered(value: unknown, declaration: AuthorizationDeclaration): boolean {
    return value instanceof RegisteredOperation && #serve in value && value.declaration === declaration;
  }
}

export type SessionOperation = RegisteredOperation<MemberDeclaration, Response>;
export const isOperationHandler = RegisteredOperation.registered;

/** Only transport composition receives the guarded store. The handler cannot supply a different target or operation. */
export function operationHandler<const D extends MemberDeclaration, K extends MemberOf<D>, F extends Field,
  Answer extends OperationAnswer, Output extends OperationAnswer>(
  declaration: D, subject: K, keys: readonly F[], factory: Factory<D, K, F, Answer>, callback: OperationHandler<D, K, F, Answer, Output>,
) {
  if (!validOperation(declaration) || declaration.transport !== 'http' || subject !== 'member' || !declaration.subjects.includes(subject)
    || typeof factory !== 'function' || typeof callback !== 'function') throw new Error('Invalid session operation');
  const { action } = declaration;
  const policy = Object.freeze({
    ...declaration, source: Object.freeze({ ...declaration.source }), subjects: Object.freeze([...declaration.subjects]),
    action: typeof action === 'string' ? action : Object.freeze({ ...action, actions: Object.freeze([...action.actions]) }),
  });
  const selected = Object.freeze([...keys]);
  return new RegisteredOperation<D, Output>(issuer, policy, subject, selected, async (db, decision, memberId, decoded) => {
    const input = select(selected, decoded);
    const perform = factory(db, decision.scope as ScopeFor<D, K>, memberId);
    let result: Promise<Answer> | undefined;
    const port = Object.freeze({
      subject, source: policy.source.kind, resource: policy.resource, resolver: policy.resolver, action: decision.action,
      result: () => result ??= perform(input),
    }) as OperationPort<D, K, Answer>;
    return callback(input, port);
  });
}

export function sessionFields(operation: SessionOperation, searchParams: URLSearchParams, body: Record<string, unknown>): OperationFields | Response {
  const data: OperationFields = {};
  const decode: Record<Field, () => Response | void> = {
    cursor() { data.cursor = searchParams.get('cursor') ?? undefined; },
    limit() {
      const raw = searchParams.get('limit');
      if (raw !== null && !/^[0-9]+$/.test(raw)) return badRequest('limit must be a positive integer');
      if (raw !== null) data.limit = Number(raw);
    },
    status() {
      if (body.status !== undefined && typeof body.status !== 'string') return badRequest('status must be a string');
      data.status = body.status;
    },
    revision() {
      if (body.revision !== undefined && typeof body.revision !== 'number') return badRequest('revision must be a number');
      data.revision = body.revision;
    },
  };
  for (const key of operation.keys) {
    const refusal = decode[key]();
    if (refusal) return refusal;
  }
  return data;
}
