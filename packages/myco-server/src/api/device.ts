import { administration } from '../auth/operation-handler.js';
import { deviceError, deviceUserCode } from '../auth/device.js';

/** Every device decision names its request by the code the person typed. */
const named = ({ form, fields }: { form: string; fields: Readonly<Record<string, unknown>> }): { userCode: string } | Response => {
  const userCode = deviceUserCode(form === 'object' ? fields : null);
  return userCode instanceof Response ? userCode : { userCode };
};
const answer = (result: object | { refused: Parameters<typeof deviceError>[0]; status?: number }): Response =>
  'refused' in result ? deviceError(result.refused, result.status) : Response.json(result);

export const handleDevicePreview = administration('previewDevice', named, answer);
export const handleDeviceApprove = administration('approveDevice', named, answer);
export const handleDeviceDeny = administration('denyDevice', named, answer);
