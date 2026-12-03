import {
  endStatements, feedStatements, identifierAt, isSelectStatement, newStatementScan, normalizeDefinition, significantStatement,
} from '@myco-server-worker/db/sql-statements.js';
import type { TableDeclaration } from '@myco-server-worker/db/table-declaration.js';
import { sessionActionsOf } from './table-declaration-gates.js';

export type SchemaTrigger = { name: string; tbl_name: string; sql: string };

// Quoted values and identifiers are whole tokens, so a literal 'BEGIN DELETE' cannot open the body.
const triggerTokens = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|\bBEGIN(?=\s+(?:INSERT|UPDATE|DELETE|REPLACE|SELECT|WITH)\b)/gi;
const write = /^(?:(?:INSERT|REPLACE)(?:\s+OR\s+\w+)?\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+/i;

function targetsOf(trigger: SchemaTrigger): Set<string> {
  const sql = normalizeDefinition(trigger.sql);
  const begin = [...sql.matchAll(triggerTokens)].find(token => token[0].toUpperCase() === 'BEGIN');
  const end = /\bEND$/i.exec(sql);
  if (begin === undefined || end === null) throw new Error(`Cannot read the body of schema trigger ${trigger.name}.`);
  const targets = new Set<string>();
  const observe = (statement: string) => {
    const command = significantStatement(statement);
    if (command === '' || isSelectStatement(command)) return;
    const verb = write.exec(command);
    const target = verb === null ? null : identifierAt(command, verb[0].length);
    if (target === null || target.qualified) throw new Error(`Cannot read a write target in schema trigger ${trigger.name}: ${command}`);
    targets.add(target.name.toLowerCase());
  };
  const scan = newStatementScan();
  feedStatements(scan, sql.slice(begin.index + begin[0].length, end.index), 'all', observe);
  endStatements(scan, 'all', observe);
  return targets;
}

export function assertTriggerFollows(
  declarations: readonly TableDeclaration[], tables: ReadonlySet<string>, triggers: readonly SchemaTrigger[],
): void {
  const sourcesByTarget = new Map<string, Set<string>>();
  for (const trigger of triggers) for (const target of targetsOf(trigger)) {
    const sources = sourcesByTarget.get(target) ?? new Set<string>();
    sources.add(trigger.tbl_name);
    sourcesByTarget.set(target, sources);
  }
  for (const entry of declarations) for (const action of sessionActionsOf(entry)) {
    if (action.kind !== 'trigger') continue;
    const { table } = entry;
    const listed = new Set(action.follows);
    for (const source of listed) {
      if (!tables.has(source)) throw new Error(`${table} lists ${source} in trigger follows, but it is not a migrated table.`);
    }
    const actual = sourcesByTarget.get(table.toLowerCase()) ?? new Set<string>();
    const missing = [...actual].filter(source => !listed.has(source)).sort();
    const extra = [...listed].filter(source => !actual.has(source)).sort();
    if (!actual.size || missing.length || extra.length) {
      throw new Error(`${table} trigger follows must name its migrated trigger writers. Missing: ${missing.join(', ') || 'none'}. Extra: ${extra.join(', ') || 'none'}.`);
    }
  }
}
