/** What a recorded tool call adds to its turn and its session, and the action it was. Every count of calls asks here. */
import type { ToolAction } from '@goondocks/myco-shared/activity/contract';
import { mycoCallFields } from '@goondocks/myco-shared/activity/recognise';
import type { DocRecord } from './document.js';

/** An absent result is an unknown outcome; only a tool's reported error counts as a failure. */
export const reportedToolFailure = (record: DocRecord): boolean => record.reported_error === true || record.success === 0
  && (record.result_reason == null || record.result_reason === 'reported');

/** The action a record is of Myco's own: as it was told when the call was stored, else by the call itself. */
export function recordMycoFields(record: DocRecord): { tool: string | null; op: string | null } {
  const fields = mycoCallFields(String(record.tool_name ?? ''), record.input);
  return { tool: typeof record.myco_tool === 'string' ? record.myco_tool : fields.mycoTool ?? null,
    op: typeof record.myco_op === 'string' ? record.myco_op : fields.mycoOp ?? null };
}

/** One record's contribution to call counts and technical details. Unmarked records retain their recorded semantics. */
export function toolContribution(record: DocRecord | null) {
  const script = record?.tool_role === 'script';
  const nested = record?.nested === true;
  // Myco activity and known edits remain visible for calls that a nested agent made.
  const details = record?.k === 'tool' && !script;
  const counted = details && (!nested || record.tool_role === 'script-child');
  return {
    details, calls: Number(counted), failed: Number(counted && reportedToolFailure(record)),
    nested: Number(nested), scripts: Number(script),
  };
}

/** The action a record adds to its turn and its session, by what was noted of the call or else by the record; null where it adds none. */
export function actionAdded(record: DocRecord | null, noted?: { tool: string | null; op: string | null }): (ToolAction & { failed: number }) | null {
  const contribution = toolContribution(record);
  if (record === null || !contribution.details) return null;
  const { tool, op } = noted ?? recordMycoFields(record);
  return tool === null ? null : { tool: 'myco', action: tool, operation: op, failed: contribution.failed };
}

/** The name an action is counted under. */
export const actionKey = ({ action, operation }: Pick<ToolAction, 'action' | 'operation'>): string => action + (operation === null ? '' : `:${operation}`);
