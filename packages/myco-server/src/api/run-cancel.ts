import { cancelOperation } from '../auth/operation-handler.js';
import { notFound, ok } from './scope.js';

export const handleCancelRun = cancelOperation(runId => runId === null ? notFound() : ok({ cancelled: true, runId }));
