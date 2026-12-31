/**
 * `GET /api/signals`: the open signals of the Deployment, or with `?project=` of one project's repository, each with how it
 * stands. `/api/signals/decisions` lists what people decided of them, and takes a decision or takes one back; a decision
 * about a signal of one project names it in `?project=`. Admin only, by the route's declared authority: every one is about
 * the Deployment's own operation.
 *
 * `GET /api/signals/mine` answers the same of the reader's own machines, for every member.
 * `/api/machines/{machineId}/signals/decisions` lists what was decided about one and decides, for the person whose machine
 * it is alone.
 */
import { SIGNAL_CHECKS, SIGNAL_CHOICES, type SignalChoice, type SignalKind } from '@goondocks/myco-shared/signals';
import { deploymentOperation, ownResource, type CommandRequest } from '../auth/operation-handler.js';
import { badRequest, ok } from './scope.js';

export const handleSignals = deploymentOperation('signals', () => undefined, ok);
export const handleSignalDecisions = deploymentOperation('decisions', () => undefined, ok);

const isKind = (value: unknown): value is SignalKind => typeof value === 'string' && Object.hasOwn(SIGNAL_CHECKS, value);
const isChoice = (value: unknown): value is SignalChoice => (SIGNAL_CHOICES as readonly unknown[]).includes(value);
/** A decision the signal no longer allows is refused as a conflict: what the person saw is not what stands. */
const settled = (answer: { id: string } | { refused: string; message: string }): Response => Response.json(answer, { status: 'refused' in answer ? 409 : 200 });

const decision = ({ kind, key, seen, choice }: CommandRequest['fields']) =>
  isKind(kind) && typeof key === 'string' && typeof seen === 'string' && isChoice(choice) ? { kind, key, seen, choice }
    : badRequest('name a signal by its `kind` and `key`, what was `seen` of it, and one `choice`');

export const handleDecideSignal = deploymentOperation('decideSignal', ({ fields }) => decision(fields), settled);
export const handleUndoDecision = deploymentOperation('undoDecision', ({ params: { id } }) => ({ id }), settled);

export const handleOwnSignals = ownResource('signals', () => undefined);
export const handleOwnSignalDecisions = ownResource('signalDecisions', () => undefined);
export const handleDecideOwnSignal = ownResource('decideSignal', ({ fields }) => decision(fields), settled);
export const handleUndoOwnDecision = ownResource('undoDecision', ({ id }) => ({ id }), settled);
