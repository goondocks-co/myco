import { administration, enrollmentOperation } from '../auth/operation-handler.js';
import { deviceAnswer, deviceError, deviceUserCode, metadata, type RunnerRegistration } from '../auth/device.js';
import { ENROLLMENT_IDENTITY_PATTERN } from '../auth/enrollment.js';
import { parseRunnerCredentialChoices } from '@goondocks/myco-shared/runner-fleet';
import { RUNNER_NAME_PATTERN, RUNNER_TOKEN_PATTERN } from '../auth/runners.js';
import { badRequest, type DecodedBody } from './scope.js';

/** `POST /auth/device/start`: a machine asks a person to answer for it. */
export const handleDeviceStart = enrollmentOperation('startDevice', (body) => {
  const { machineId, machineName, os, ...rest } = body.form === 'object' ? body.fields : {};
  return Object.keys(rest).length || typeof machineId !== 'string' || !ENROLLMENT_IDENTITY_PATTERN.test(machineId) || !metadata(machineName) || !metadata(os)
    ? badRequest('machineId, machineName and os are required') : { machineId, machineName, os };
}, deviceAnswer);

const polled = (body: DecodedBody) => {
  const { device_code: deviceCode, ...rest } = body.form === 'object' ? body.fields : {};
  return Object.keys(rest).length || typeof deviceCode !== 'string' ? deviceError('invalid_request') : { deviceCode };
};

/** `POST /auth/device/poll`: the same machine asks whether anyone has, and is handed its credential once someone did. */
export const handleDevicePoll = enrollmentOperation('pollDevice', polled, deviceAnswer);

/** `POST /auth/runner/start`: a machine asks a person to register it as a runner, under the bearer its client generated. */
export const handleRunnerDeviceStart = enrollmentOperation('startRunner', (body): RunnerRegistration | Response => {
  const { name, machineId, machineName, os, candidate, replace, runnerId, credentialChoices, ...rest } = body.form === 'object' ? body.fields : {};
  if (Object.keys(rest).length || (replace !== undefined && typeof replace !== 'boolean')
    || (runnerId !== undefined && (replace !== true || typeof runnerId !== 'string' || !ENROLLMENT_IDENTITY_PATTERN.test(runnerId)))
    || typeof name !== 'string' || !RUNNER_NAME_PATTERN.test(name)
    || typeof machineId !== 'string' || !ENROLLMENT_IDENTITY_PATTERN.test(machineId) || !metadata(machineName) || !metadata(os)
    || typeof candidate !== 'string' || !RUNNER_TOKEN_PATTERN.test(candidate)) {
    return badRequest('name, machineId, machineName, os and candidate are required');
  }
  try {
    return { name, machineId, machineName, os, candidate, credentialChoices: parseRunnerCredentialChoices(JSON.stringify(credentialChoices === undefined ? {} : credentialChoices)),
      ...(replace === true ? { replacing: { runnerId } } : {}) };
  } catch { return badRequest('choose this machine or a stored key for each named agent'); }
}, result => 'candidateKnown' in result ? badRequest('stage a fresh candidate') : deviceAnswer(result));

/** `POST /auth/runner/poll`: the same machine asks whether anyone has approved it, and learns which runner it is. */
export const handleRunnerDevicePoll = enrollmentOperation('pollRunner', polled, deviceAnswer);

/** Every device decision names its request by the code the person typed. */
export const namedDevice = (body: { form: 'object'; fields: Readonly<Record<string, unknown>> } | { form: 'json' | 'text' }): { userCode: string } | Response => {
  const userCode = deviceUserCode(body.form === 'object' ? body.fields : null);
  return userCode instanceof Response ? userCode : { userCode };
};

export const handleDevicePreview = administration('previewDevice', namedDevice, deviceAnswer);
export const handleDeviceApprove = administration('approveDevice', namedDevice, deviceAnswer);
export const handleDeviceDeny = administration('denyDevice', namedDevice, deviceAnswer);
