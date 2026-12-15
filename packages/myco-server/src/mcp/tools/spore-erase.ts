import { isRefusal } from '@goondocks/myco-shared/contract';
import { sporeEraseContract } from '@goondocks/myco-shared/spore-erase-contract';
import { answerSporeErase, sporeEraseTarget } from '../../core/spore-erase.js';
import { failure, scopeOf } from '../context.js';
import { toolOperation } from '../operation.js';

/** `myco_spores` op "erase", for an administrator: the operation behind the dashboard's Erase. */
export const sporeEraseTool = toolOperation(sporeEraseContract.options, sporeEraseContract.answer, sporeEraseContract.statuses)(
  async (input, ctx) => {
    const scope = await scopeOf(ctx, input);
    if (scope === null) return failure('Project not found');
    const target = sporeEraseTarget(input.id, input.expect_revision);
    return isRefusal(target) ? target : { input: { projectId: scope.projectId, ...target } };
  },
  (request, { env, now, principal }) => answerSporeErase({ env, ...request, memberId: principal.kind === 'member' ? principal.memberId : null, now }),
);
