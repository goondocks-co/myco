import type { OperationAnswer, OperationFields, OperationHandler, OperationPort, OperationSubject } from '../context.js';
import { admittedFor, validOperation, type AuthorizationDeclaration, type Authorized, type ProjectSet, type ReadScope } from './authorization.js';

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

class RegisteredOperation<D extends AuthorizationDeclaration, K extends OperationSubject<D>, F extends Field, Answer extends OperationAnswer, Output extends OperationAnswer> {
  readonly declaration: D;
  readonly #callback: OperationHandler<D, K, F, Answer, Output>;
  readonly #fields: readonly F[];

  constructor(declaration: D, readonly subject: K, keys: readonly F[], callback: OperationHandler<D, K, F, Answer, Output>) {
    if (!validOperation(declaration) || typeof callback !== 'function' || !declaration.subjects.includes(subject)) throw new Error('Undeclared operation subject');
    const { action } = declaration;
    this.declaration = Object.freeze({
      ...declaration, source: Object.freeze({ ...declaration.source }), subjects: Object.freeze([...declaration.subjects]),
      action: typeof action === 'string' ? action : Object.freeze({ ...action, actions: Object.freeze([...action.actions]) }),
    });
    this.#callback = callback;
    this.#fields = Object.freeze([...keys]);
    Object.freeze(this);
  }

  async invoke(decision: Authorized, decoded: Pick<OperationFields, F>,
    perform: (scope: ScopeFor<D, K>, input: Readonly<Pick<OperationFields, F>>) => Promise<Answer>): Promise<Output> {
    if (!admittedFor(decision, this.declaration) || decision.subject.kind !== this.subject) throw new Error('Wrong operation admission');
    const input = select(this.#fields, decoded);
    let result: Promise<Answer> | undefined;
    const port = Object.freeze({
      subject: this.subject, source: this.declaration.source.kind, resource: this.declaration.resource,
      resolver: this.declaration.resolver, action: decision.action,
      result: () => result ??= perform(decision.scope as ScopeFor<D, K>, input),
    }) as OperationPort<D, K, Answer>;
    return this.#callback(input, port);
  }

  static registered(value: unknown, declaration: AuthorizationDeclaration): boolean {
    return value instanceof RegisteredOperation && #callback in value && value.declaration === declaration;
  }
}

export const isOperationHandler = RegisteredOperation.registered;

export function operationHandler<const D extends AuthorizationDeclaration, K extends OperationSubject<D>, F extends Field, Answer extends OperationAnswer, Output extends OperationAnswer>(
  declaration: D, subject: K, keys: readonly F[], callback: OperationHandler<D, K, F, Answer, Output>,
) {
  return new RegisteredOperation(declaration, subject, keys, callback);
}
