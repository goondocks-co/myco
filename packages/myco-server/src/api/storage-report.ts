import { storageContract } from '@goondocks/myco-shared/storage-contract';
import { administerServer } from '../auth/operation-handler.js';
import { ok } from './scope.js';

/** `GET /api/storage`: how full the database is, what holds it and when it would reach its limit. */
export const storageOperation = administerServer('storage', () => undefined, ok, storageContract.answer);
