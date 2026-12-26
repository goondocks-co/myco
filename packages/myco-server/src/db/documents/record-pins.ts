import { CAPTURE_RULE_BUNDLES } from '@goondocks/myco-shared/capture-rules-data';
import { assertRecordIdentityDeclaration, type RecordIdScheme } from '@goondocks/myco-shared/record-identity';
import { CodedFailure } from '../../core/document-errors.js';

const DECLARED_RECORD_IDENTITIES: Readonly<Record<string, unknown>> = Object.fromEntries(
  CAPTURE_RULE_BUNDLES.filter(bundle => bundle.recordIdentity !== undefined).map(bundle => [bundle.name, bundle.recordIdentity]),
);

/** The current record scheme each manifest declares. */
export const DECLARED_RECORD_SCHEMES: Readonly<Record<string, RecordIdScheme>> = Object.fromEntries(
  CAPTURE_RULE_BUNDLES.flatMap(bundle => bundle.recordIdentity === undefined ? [] : [[bundle.name, bundle.recordIdentity.scheme]]),
);

export type RecordSchemeRefusal = 'record_identity_scheme_conflict' | 'record_identity_scheme_unsupported';

export class RecordSchemeError extends CodedFailure {
  constructor(readonly code: RecordSchemeRefusal) {
    super(code);
    this.name = 'RecordSchemeError';
  }
}

const SQL_SAFE = /^[a-z0-9-]+$/;

/** The declared record schemes by agent, each validated: an invalid declaration refuses with `record_identity_scheme_unsupported`. */
export function recordDeclarations(declarations: Readonly<Record<string, unknown>> = DECLARED_RECORD_IDENTITIES): [agent: string, scheme: string][] {
  return Object.entries(declarations).map(([name, declaration]) => {
    try {
      assertRecordIdentityDeclaration(name, declaration);
      if (!SQL_SAFE.test(name) || !SQL_SAFE.test(declaration.scheme)) throw new Error();
    } catch {
      throw new RecordSchemeError('record_identity_scheme_unsupported');
    }
    return [name, declaration.scheme];
  });
}

/**
 * A registering transcript's immutable pin, selected from validated manifest declarations, over the slots holding the
 * transcript's agent and the legacy scheme an undeclared agent takes.
 */
export function recordSchemeSql(agent: string, legacy: string, declarations?: Readonly<Record<string, unknown>>): string {
  const arms = recordDeclarations(declarations).map(([name, scheme]) => `WHEN '${name}' THEN '${scheme}'`);
  return arms.length === 0 ? legacy : `COALESCE(CASE ${agent} ${arms.join(' ')} END, ${legacy})`;
}
