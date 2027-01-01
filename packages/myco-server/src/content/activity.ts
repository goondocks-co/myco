/** What a recorded tool call adds to its turn and its session, and the action it was. Every count of calls asks here. */
import { callArguments } from '@goondocks/myco-shared/activity/calls';
import type { CallActivity, PluginManifest, ToolAction } from '@goondocks/myco-shared/activity/contract';
import { mycoCallFields, recognise, recogniseCommand } from '@goondocks/myco-shared/activity/recognise';
import { MYCO } from '@goondocks/myco-shared/activity/plugins';
import { CAPTURE_RULE_BUNDLES } from '@goondocks/myco-shared/capture-rules-data';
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

/**
 * What a call did with declared tools, but for a call of Myco's own tools, which has its two fields. It is told once,
 * when the call is stored: its input may not stay beside it.
 */
export function callActivity(record: DocRecord, harness: string | null, plugins: readonly PluginManifest[]): CallActivity | null {
  const name = String(record.tool_name ?? '');
  const fields = CAPTURE_RULE_BUNDLES.find((bundle) => bundle.name === harness)?.commandTools?.filter(({ tool }) => tool === name) ?? [];
  if (fields.length === 0) {
    const action = recognise(name, record.input, [MYCO, ...plugins]);
    return action === null || action.tool === 'myco' ? null : { actions: [action], shared: false };
  }
  const input = callArguments(record.input);
  const command = fields.map(({ field }) => input?.[field]).find((value) => value !== undefined);
  const activity = recogniseCommand(command, [MYCO, ...plugins]);
  return activity.actions.length === 0 ? null : activity;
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

/** The actions a record adds beside a call of Myco's own tools. Its failure is an action's where the call did nothing else. */
export function otherActionsAdded(record: DocRecord): (ToolAction & { failed: number })[] {
  const { details, failed } = toolContribution(record);
  const activity = record.activity as CallActivity | null | undefined;
  return !details || activity == null ? [] : activity.actions.map((action) => ({ ...action, failed: activity.shared ? 0 : failed }));
}

/** Every action a call was, whatever became of it. */
export function recordActions(record: DocRecord): ToolAction[] {
  const { tool, op } = recordMycoFields(record);
  return tool === null ? (record.activity as CallActivity | null | undefined)?.actions ?? [] : [{ tool: 'myco', action: tool, operation: op }];
}

/** Whether a call did anything beside its one action, so that its failure may not be that action's. */
export const isShared = (record: DocRecord): boolean => (record.activity as CallActivity | null | undefined)?.shared === true;

/** The name an action is counted under. */
export const actionKey = ({ action, operation }: Pick<ToolAction, 'action' | 'operation'>): string => action + (operation === null ? '' : `:${operation}`);

/** The name an action is counted under among every tool's. */
export const toolActionKey = (action: ToolAction): string => `${action.tool}/${actionKey(action)}`;
