import { DocumentFailure } from '../../core/document-errors.js';
import type { CaptureRuleBundle } from '@goondocks/myco-shared/capture-rules';
import { getAtPath } from '@goondocks/myco-shared/dot-path';
import { MAX_FILE_PATH_CHARS, MAX_FILES_AFFECTED } from '@goondocks/myco-shared/member-protocol';
import { lineTime, optionalRecordSource, recordId, str, type DerivedEvent, type ParsedLine, type ParserInput } from './index.js';

/** Completed calls with their own source ids, including tools invoked inside an orchestration call. */
export async function completedTool(input: ParserInput, capture: CaptureRuleBundle | undefined, line: ParsedLine, owner: { promptId?: string; turnId?: string; directCalls: ReadonlyMap<string, unknown> }): Promise<DerivedEvent | null> {
  if (capture === undefined) return null;
  const { value, offset, undatedAt } = line;
  const agent = capture.name;
  const shape = capture.completedTools
    ?.find(rule => Object.entries(rule.match).every(([path, expected]) => getAtPath(value, path) === expected));
  if (shape === undefined) return null;
  const key = str(getAtPath(value, shape.key));
  const name = shape.name ?? (shape.nameAt === undefined ? undefined : str(getAtPath(value, shape.nameAt)));
  if (key === undefined || name === undefined) throw new DocumentFailure('completed_tool_identity_absent');
  const source = optionalRecordSource(input, agent, { kind: 'tool-call', record: value, role: 'result' });
  if (source === undefined || !('key' in source) || source.key !== key) throw new DocumentFailure('completed_tool_source_absent');
  const server = shape.serverAt === undefined ? undefined : str(getAtPath(value, shape.serverAt));
  const output = getAtPath(value, shape.outputAt);
  const exit = shape.exitCodeAt === undefined ? undefined : getAtPath(value, shape.exitCodeAt);
  const status = shape.statusAt === undefined ? undefined : getAtPath(value, shape.statusAt);
  const failed = (typeof exit === 'number' && exit !== 0) || (shape.failedStatus !== undefined && status === shape.failedStatus);
  const args = shape.inputAt === undefined
    ? Object.fromEntries(Object.entries(shape.inputFields ?? {}).map(([field, path]) => [field, getAtPath(value, path)]))
    : getAtPath(value, shape.inputAt);
  const text = typeof output === 'string' ? output : JSON.stringify(output) ?? '';
  const changed = shape.fileKeysAt === undefined ? undefined : getAtPath(value, shape.fileKeysAt);
  const files = changed !== null && typeof changed === 'object' ? Object.keys(changed).filter(path => path.length <= MAX_FILE_PATH_CHARS).slice(0, MAX_FILES_AFFECTED) : [];
  const sourceTurn = shape.turnAt === undefined ? undefined : str(getAtPath(value, shape.turnAt));
  const promptId = sourceTurn === undefined || sourceTurn === owner.turnId ? owner.promptId : undefined;
  // These completion shapes carry the script's own calls by id, alongside completions of direct calls.
  const nested = !owner.directCalls.has(key);
  return {
    kind: 'tool.use', source, offset, callOffset: offset, outcomeOffset: offset,
    toolRole: capture.scriptTools === undefined ? undefined : nested ? 'script-child' : 'direct',
    createdAt: lineTime(value, input.now, undatedAt),
    payload: { nested, toolCallId: await recordId(input, agent, { kind: 'tool-call', source, offset }), promptId,
      toolName: server === undefined ? name : `mcp__${server}__${name}`, input: args ?? {}, output: text, success: true, ...(failed ? { reportedError: true } : {}), ...(files.length > 0 ? { filesAffected: files } : {}),
    },
  };
}
