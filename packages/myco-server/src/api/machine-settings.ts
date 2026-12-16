/**
 * A machine's settings on the dashboard (#1393): read and set by the member the machine joined as, and by nobody else.
 * The machine is the path's alone: a body naming another machine changes nothing about which one is written.
 * Setting a leaf to its default resets it. The machine picks a change up at its next session start.
 */
import { sessionRefusal } from '../auth/http-authorization.js';
import { ownResource } from '../auth/operation-handler.js';
import { deny } from '../auth/operation-input.js';
import { notFound, ok } from './scope.js';

/** Every leaf of one machine. */
export const handleMachineSettings = ownResource('machineSettings', () => undefined,
  held => held === null ? sessionRefusal(deny('not_claimant')) : ok(held));

/** Set one leaf of one machine; its default resets it. */
export const handleSetMachineSetting = ownResource('setMachineSetting', ({ leaf, form, fields }) => form !== 'object' || !('value' in fields)
  ? Response.json({ applied: false, reason: 'malformed', detail: 'body must be a JSON object carrying a value' }, { status: 400 })
  : { leaf, value: fields.value, reset: fields.reset === true },
written => {
  if (written.applied) return ok({ applied: true });
  if (written.reason === 'absent') return notFound();
  return Response.json(written, { status: written.reason === 'conflict' ? 409 : 400 });
});
