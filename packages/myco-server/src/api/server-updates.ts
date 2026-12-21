import { cancelUpdate, requestUpdate, serverUpdateContract, updateReceipt, type UpdateConflict } from '@goondocks/myco-shared/server-update';
import { administerServer } from '../auth/operation-handler.js';
import { ok } from './scope.js';

const malformed = () => Response.json({ error: 'invalid_request' }, { status: 400 });
const receipt = (result: { id: string } | UpdateConflict) => 'error' in result
  ? Response.json(result, { status: 409 }) : ok(result);

export const handleServerUpdate = administerServer('serverUpdate', () => undefined, ok, serverUpdateContract.answer);
export const handleRequestServerUpdate = administerServer('requestUpdate', ({ fields }) =>
  requestUpdate.safeParse(fields).data ?? malformed(), receipt, updateReceipt);
export const handleCancelServerUpdate = administerServer('cancelUpdate', ({ fields }) =>
  cancelUpdate.safeParse(fields).data?.id ?? malformed(), receipt, updateReceipt);
