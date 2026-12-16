import { administration, enrollmentOperation } from '../auth/operation-handler.js';
import { deviceAnswer, deviceError, deviceUserCode, metadata } from '../auth/device.js';
import { ENROLLMENT_IDENTITY_PATTERN } from '../auth/enrollment.js';
import { badRequest } from './scope.js';

/** `POST /auth/device/start`: a machine asks a person to answer for it. */
export const handleDeviceStart = enrollmentOperation('startDevice', (body) => {
  const { machineId, machineName, os, ...rest } = body.form === 'object' ? body.fields : {};
  return Object.keys(rest).length || typeof machineId !== 'string' || !ENROLLMENT_IDENTITY_PATTERN.test(machineId) || !metadata(machineName) || !metadata(os)
    ? badRequest('machineId, machineName and os are required') : { machineId, machineName, os };
}, deviceAnswer);

/** `POST /auth/device/poll`: the same machine asks whether anyone has, and is handed its credential once someone did. */
export const handleDevicePoll = enrollmentOperation('pollDevice', (body) => {
  const { device_code: deviceCode, ...rest } = body.form === 'object' ? body.fields : {};
  return Object.keys(rest).length || typeof deviceCode !== 'string' ? deviceError('invalid_request') : { deviceCode };
}, deviceAnswer);

/** Every device decision names its request by the code the person typed. */
const named = ({ form, fields }: { form: string; fields: Readonly<Record<string, unknown>> }): { userCode: string } | Response => {
  const userCode = deviceUserCode(form === 'object' ? fields : null);
  return userCode instanceof Response ? userCode : { userCode };
};

export const handleDevicePreview = administration('previewDevice', named, deviceAnswer);
export const handleDeviceApprove = administration('approveDevice', named, deviceAnswer);
export const handleDeviceDeny = administration('denyDevice', named, deviceAnswer);
