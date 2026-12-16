import { isRefusal } from '@goondocks/myco-shared/contract';
import { sporeEraseContract } from '@goondocks/myco-shared/spore-erase-contract';
import { sporeEraseTarget } from '../../core/spore-erase.js';
import type { ToolChange } from '../../core/tool-changes.js';
import { toolOperation } from '../operation.js';

/** `myco_spores` op "erase", for an administrator: the operation behind the dashboard's Erase. */
export const sporeEraseTool = toolOperation(sporeEraseContract.options, sporeEraseContract.answer, sporeEraseContract.statuses)(
  async (input) => {
    const target = sporeEraseTarget(input.id, input.expect_revision);
    return isRefusal(target) ? target : { input: target };
  },
  (target, { erase }: ToolChange<'eraseSpore'>) => erase(target),
);
