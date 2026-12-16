import type { Decoded } from '@goondocks/myco-shared/contract';
import { KEY_DAYS_ERROR } from '@goondocks/myco-shared/key-lifetime';
import { telemetryKeyContract, telemetryKeyRequest } from '@goondocks/myco-shared/telemetry-key-contract';
import { telemetryKeyOperation } from '../auth/operation-handler.js';
import { TELEMETRY_KEY_LIMIT } from '../core/telemetry-policy.js';
import { refusalResponse } from './operation.js';
import { ok } from './scope.js';

const statuses = { invalid_key: 400, telemetry_key_limit: 409, not_found: 404 };
type Issued = Decoded<typeof telemetryKeyContract.issued>;

const refuse = (code: keyof typeof statuses, message: string): Response => refusalResponse(statuses, { kind: 'refused', code, message });
const issued = (key: Issued): Response => Response.json(key, { status: 201 });
const nothing = () => undefined;

export const telemetryKeysOperation = telemetryKeyOperation('list', nothing, ok, telemetryKeyContract.list);

export const issueTelemetryKeyOperation = telemetryKeyOperation('issue', (body) => {
  const parsed = telemetryKeyRequest.safeParse(body.form === 'object' ? body.fields : null);
  if (!parsed.success) return refuse('invalid_key', parsed.error.issues[0]?.path[0] === 'expires_in_days' ? KEY_DAYS_ERROR
    : 'Supply a label of 1 to 80 printable characters and optional expires_in_days.');
  return { label: parsed.data.label.trim(), ttlDays: parsed.data.expires_in_days };
}, key => key === null ? refuse('telemetry_key_limit',
  `No key was saved. Myco has ${TELEMETRY_KEY_LIMIT} live telemetry keys. Revoke an unused key before creating another.`) : issued(key), telemetryKeyContract.issued);

export const rotateTelemetryKeyOperation = telemetryKeyOperation('rotate', nothing,
  key => key === null ? refuse('not_found', 'No live telemetry key found') : issued(key), telemetryKeyContract.issued);

export const revokeTelemetryKeyOperation = telemetryKeyOperation('revoke', nothing, ok);
export const forgetTelemetryKeyOperation = telemetryKeyOperation('forget', nothing, ok);
