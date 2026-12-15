import { isRefusal } from '@goondocks/myco-shared/contract';
import { sporeEraseContract } from '@goondocks/myco-shared/spore-erase-contract';
import { answerSporeErase, sporeEraseTarget } from '../core/spore-erase.js';
import { ownerOperation } from './operation.js';
import { notFound, parseJsonObject, resolveProjectScope } from './scope.js';

/** `POST …/spores/{sporeId}/erase` with `{ revision }`: erase the spore the page showed, as the signed-in administrator. */
export const sporeEraseOperation = ownerOperation(sporeEraseContract.answer, sporeEraseContract.statuses)(
  async (env, ctx) => {
    const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId ?? '');
    if (scope === null) return notFound();
    const target = sporeEraseTarget(ctx.params.sporeId, parseJsonObject(await ctx.request.text())?.revision);
    return isRefusal(target) ? target : { projectId: scope.projectId, ...target };
  },
  (env, ctx, request) => answerSporeErase({ env, ...request, memberId: ctx.member.id, now: ctx.now }),
);
