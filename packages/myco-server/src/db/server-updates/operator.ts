import { operatorStatements, type OperatorSql } from '@goondocks/myco-shared/server-update';
import type { RelationalStore } from '../../core/adapters.js';
import { request } from './requests.js';
import { read, rows, write } from '../index.js';

const READS = new Set(['snapshot', 'tables', 'ended']);
const statements = new Map(Object.entries(operatorStatements).map(([operation, sql]) => {
  const name = 'operator.' + operation;
  return [String(sql), operation === 'request' ? request : READS.has(operation) ? read<OperatorSql['values'], unknown>({ name, sql })
    : write<OperatorSql['values'], unknown>({ name, sql })] as const;
}));

export function operatorRows(db: RelationalStore, command: OperatorSql) {
  const statement = statements.get(command.sql);
  if (!statement) throw new Error('Unknown server operator statement.');
  return rows(db, statement.bind(...command.values));
}
