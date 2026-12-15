import { storageContract } from '@goondocks/myco-shared/storage-contract';
import { readStorage } from '../core/storage-report.js';
import { ownerOperation } from './operation.js';

/** `GET /api/storage`: how full the database is, what holds it and when it would reach its limit. */
export const storageOperation = ownerOperation(storageContract.answer, {})(async () => ({}), (env, ctx) => readStorage(env, ctx.now));
