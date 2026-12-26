import { isRefusal } from '@goondocks/myco-shared/contract';
import { sporeEraseContract } from '@goondocks/myco-shared/spore-erase-contract';
import { projectCommand } from '../auth/operation-handler.js';
import { sporeEraseTarget } from '../core/spore-erase.js';
import { refusalResponse } from './operation.js';
import { idParam } from './scope.js';

const { answer, statuses } = sporeEraseContract;

/** `POST …/spores/{sporeId}/erase` with `{ revision }`: erase the spore the page showed, as the signed-in administrator. */
export const sporeEraseOperation = projectCommand('eraseSpore', ({ params, fields }) => {
  const target = sporeEraseTarget(idParam(params.sporeId), fields.revision);
  return isRefusal(target) ? refusalResponse(statuses, target) : target;
}, result => isRefusal(result) ? refusalResponse(statuses, result) : Response.json(result), { answerSchema: answer });
