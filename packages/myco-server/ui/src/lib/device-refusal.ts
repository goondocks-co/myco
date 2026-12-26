import { deviceRefusal } from '@goondocks/myco-shared/member-protocol';
import { DEVICE_CODE_REFUSAL, DEVICE_MACHINE_CLAIMED_REFUSAL, DEVICE_MEMBERSHIP_REFUSAL } from '@goondocks/myco-shared/setup-guidance';
import { ApiError } from './api';

const CODE_REFUSALS: ReadonlySet<string> = new Set([deviceRefusal.key.expired_token, deviceRefusal.key.request_finished, deviceRefusal.key.invalid_user_code, deviceRefusal.key.approval_refused]);

/** Why a device code could not be read, approved or denied, wherever a person enters one, and what to do next. */
export function deviceRefusalWords(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === deviceRefusal.key.identity_claimed) return DEVICE_MACHINE_CLAIMED_REFUSAL;
    if (error.status === 403 || error.status === 404 && error.code === 'not_found') return DEVICE_MEMBERSHIP_REFUSAL;
    if (error.code !== undefined && CODE_REFUSALS.has(error.code)) return DEVICE_CODE_REFUSAL;
    if (error.status === 429) return 'Too many attempts. Wait a moment and try again.';
  }
  return 'This server could not complete the request. Try again.';
}
