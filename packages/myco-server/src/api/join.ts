import { ENROLLMENT_IDENTITY_PATTERN } from '../auth/enrollment.js';
import { enrollmentOperation } from '../auth/operation-handler.js';
import type { Classifier } from '../telemetry.js';
import { ok } from './scope.js';

const claimed = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const refuse = (code: Classifier, reason: string): Response => ok({ joined: false, code, reason });
const unread = (code: Classifier, reason: string): Response => ok({ open: false, code, reason });

/** `POST /members/invitation`: what an invitation offers, for whoever holds its key, which stands in the body alone. It spends nothing. */
export const handleReadInvitation = enrollmentOperation('readInvitation', (body) => {
  if (body.form !== 'object') return unread('parse', body.form === 'json' ? 'body must be an object' : 'body must be JSON');
  const { key, ...rest } = body.fields;
  const [unknownField] = Object.keys(rest);
  if (unknownField !== undefined) return unread('unknown_field', `unknown field ${unknownField}`);
  return typeof key === 'string' ? { key } : unread('enrollment_unknown', 'key required');
}, ok);

/** `POST /members/join`: exchanges an enrollment key for a credential. */
export const handleJoin = enrollmentOperation('join', (body) => {
  if (body.form !== 'object') return refuse('parse', body.form === 'json' ? 'body must be an object' : 'body must be JSON');
  const { key, machineId, runtimeLabel, runtimeKind, forProject, accepted, ...rest } = body.fields;
  const [unknownField] = Object.keys(rest);
  if (unknownField !== undefined) return refuse('unknown_field', `unknown field ${unknownField}`);
  if (typeof key !== 'string') return refuse('enrollment_unknown', 'key required');
  if (typeof machineId !== 'string' || !ENROLLMENT_IDENTITY_PATTERN.test(machineId)) return refuse('id_grammar', 'machineId must match the machine-id grammar');
  for (const [name, value] of [['runtimeLabel', runtimeLabel], ['runtimeKind', runtimeKind]] as const) {
    if (value !== undefined && (typeof value !== 'string' || !ENROLLMENT_IDENTITY_PATTERN.test(value))) return refuse('id_grammar', `${name} must match the machine-id grammar`);
  }
  if (forProject !== undefined && forProject !== true) return refuse('unknown_field', 'forProject may only be true');
  if (accepted !== undefined && typeof accepted !== 'string') return refuse('invalid_field', 'accepted must be the value the invitation answered');
  return { key, machineId, runtimeLabel: claimed(runtimeLabel), runtimeKind: claimed(runtimeKind), forProject: forProject === true, accepted: claimed(accepted) };
}, ok);
