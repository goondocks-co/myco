import { actionAdded, actionKey, otherActionsAdded, recordMycoFields, toolActionKey, toolContribution } from './activity.js';
import { TOOL_EVIDENCE_VERSION, type DocRecord } from './document.js';
import { CAPTURE_RULE_BUNDLES } from '@goondocks/myco-shared/capture-rules-data';
import { filesNamedByToolInput, MAX_FILE_PATH_CHARS, MAX_FILES_AFFECTED } from '@goondocks/myco-shared/member-protocol';
import { getAtPath } from '@goondocks/myco-shared/dot-path';

const ERROR_EXCERPT_CHARS = 240;

export interface ToolRollup {
  tools: { name: string; count: number }[];
  myco: { name: string; count: number; failed: number }[];
  /** What was done with declared tools beside calls of Myco's own, as `<tool>/<action>`; absent on a turn stored before it was told. */
  actions?: { name: string; count: number; failed: number }[];
  /** How many calls of each tool the harness names were an action of a declared tool, Myco's own included. */
  told?: Record<string, number>;
  firstError: string | null;
  filesEdited: number;
  lastRecordAt: number | null;
}

/** Scalar totals and the current transaction’s keyed contribution deltas. */
export interface ToolState {
  calls: Record<string, { known: boolean; name: string; tool: string | null; op: string | null; files: string[]; named: string[] }>;
  tools: [string, number][];
  myco: [string, number, number][];
  /** What was done with declared tools beside calls of Myco's own, by the tool's id and the action. */
  actions: [string, number, number][];
  files: [string, number][];
  named: [string, number][];
  errors: [string, number, string][];
  removedErrors: string[];
  evidenceReady: boolean;
  nested: number;
  scripts: number;
  total: number;
  failed: number;
  mycoCalls: number;
  /** How many of those actions each tool has. */
  used: Record<string, number>;
  /** How many calls were an action of a declared tool, Myco's own included, by the name the harness gives the call. */
  told: Record<string, number>;
  last: number | null;
}

export const emptyToolState = (): ToolState => ({ calls: {}, removedErrors: [], tools: [], myco: [], actions: [], files: [], named: [], errors: [], evidenceReady: true, nested: 0, scripts: 0, total: 0, failed: 0, mycoCalls: 0, used: {}, told: {}, last: null });

/** Named paths include patch headers; editing authority comes from the harness's capture declaration. */
export function toolFiles(record: DocRecord, harness: string | null = null): string[] {
  harness = typeof record.harness === 'string' ? record.harness : harness;
  const paths = Array.isArray(record.files_affected) ? record.files_affected.filter((p): p is string => typeof p === 'string') : [];
  let input: unknown = record.input;
  if (typeof input === 'string' && !input.startsWith('*** Begin Patch')) {
    try { input = JSON.parse(input) as unknown; } catch { return [...new Set(paths)]; }
  }
  for (const tool of CAPTURE_RULE_BUNDLES.find(bundle => bundle.name === harness)?.fileTools ?? []) {
    if (tool.tool !== record.tool_name) continue;
    const path = getAtPath(input, tool.pathField);
    if (tool.extract === 'patch') paths.push(...filesNamedByToolInput(path) ?? []);
    else if (typeof path === 'string' && path.length > 0 && path.length <= MAX_FILE_PATH_CHARS) paths.push(path);
  }
  return [...new Set([...paths, ...filesNamedByToolInput(input) ?? []])].slice(0, MAX_FILES_AFFECTED);
}

export function editedFiles(record: DocRecord, harness: string | null): string[] {
  if (record.success === 0 || !toolContribution(record).details) return [];
  harness = typeof record.harness === 'string' ? record.harness : harness;
  const declared = CAPTURE_RULE_BUNDLES.find(bundle => bundle.name === harness)?.fileTools ?? [];
  return declared.some(tool => tool.tool === record.tool_name && tool.mutates) ? toolFiles(record, harness) : [];
}

function actionCounts(entries: [string, number, number][], name: string, sign: 1 | -1, failed: number): [string, number, number][] {
  const [, calls, failures] = entries.find(([key]) => key === name) ?? [name, 0, 0];
  const next: [string, number, number] = [name, calls + sign, failures + sign * failed];
  const rest = entries.filter(([key]) => key !== name);
  return next[1] === 0 && next[2] === 0 ? rest : [...rest, next];
}

function nameCounts(counts: Record<string, number>, name: string, sign: 1 | -1): Record<string, number> {
  const next = new Map(Object.entries(counts));
  const count = (next.get(name) ?? 0) + sign;
  if (count > 0) next.set(name, count); else next.delete(name);
  return Object.fromEntries(next);
}

/** Applies a placed record's contribution, removing the held version before a merged outcome. */
export function adjustToolState(state: ToolState, record: DocRecord, harness: string | null, sign: 1 | -1): void {
  if (sign === 1 && record.tool_evidence_version !== TOOL_EVIDENCE_VERSION) state.evidenceReady = false;
  if (sign === 1) state.last = Math.max(state.last ?? 0, record.created_at);
  if (record.k !== 'tool') return;
  const contribution = toolContribution(record);
  state.total += sign * contribution.calls;
  state.failed += sign * contribution.failed;
  state.nested += sign * contribution.nested;
  state.scripts += sign * contribution.scripts;
  if (!contribution.details) return;
  const held = Object.hasOwn(state.calls, record.id) ? state.calls[record.id] : undefined;
  const myco = recordMycoFields(record);
  const call = held !== undefined && (sign === -1 || held.known) ? held : {
    known: record.call_source != null, name: String(record.tool_name ?? 'unknown'), tool: myco.tool, op: myco.op,
    files: editedFiles(record, harness), named: toolFiles(record, harness),
  };
  if (record.bodies?.input !== undefined) Object.defineProperty(state.calls, record.id, { value: call, enumerable: true, writable: true, configurable: true });
  else if (sign === 1) delete state.calls[record.id];
  const counts = (entries: [string, number][], name: string) => {
    const map = new Map(entries);
    const count = (map.get(name) ?? 0) + sign;
    if (count === 0) map.delete(name); else map.set(name, count);
    return [...map];
  };
  if (contribution.calls > 0) state.tools = counts(state.tools, call.name);
  for (const path of call.named) state.named = counts(state.named, path);
  for (const path of call.files) state.files = counts(state.files, path);
  const action = actionAdded(record, call);
  if (action !== null) {
    state.myco = actionCounts(state.myco, actionKey(action), sign, action.failed);
    state.mycoCalls += sign;
  }
  const others = otherActionsAdded(record);
  for (const other of others) {
    state.actions = actionCounts(state.actions, toolActionKey(other), sign, other.failed);
    state.used = nameCounts(state.used, other.tool, sign);
  }
  if ((action !== null || others.length > 0) && contribution.calls > 0) state.told = nameCounts(state.told, call.name, sign);
  state.removedErrors.push(record.id);
  state.errors = state.errors.filter(([id]) => id !== record.id);
  if (contribution.failed && sign === 1) state.errors.push([record.id, record.created_at, String(record.error_message ?? 'Tool call failed').slice(0, ERROR_EXCERPT_CHARS)]);
}

/** Only declared paths and missing Myco operations can gain information from a spilled input. */
export function needsToolInput(record: DocRecord, harness: string | null): boolean {
  if (record.k !== 'tool' || Object.hasOwn(record, 'harness')) return false;
  const myco = recordMycoFields(record);
  return (myco.tool !== null && myco.op === null)
    || (CAPTURE_RULE_BUNDLES.find(bundle => bundle.name === harness)?.fileTools ?? []).some(tool => tool.tool === record.tool_name);
}

/** The persisted accumulator contains scalars; keyed rows retain distinct contributions. */
export function scalarToolState(state: ToolState): string {
  return JSON.stringify({ evidenceReady: state.evidenceReady, total: state.total, failed: state.failed, mycoCalls: state.mycoCalls, nested: state.nested,
    ...(state.scripts === 0 ? {} : { scripts: state.scripts }), ...(Object.keys(state.used).length === 0 ? {} : { used: state.used }), ...(Object.keys(state.told).length === 0 ? {} : { told: state.told }), last: state.last });
}
export function parseToolState(text: string): ToolState {
  const { total, failed, mycoCalls, nested, last, evidenceReady, scripts = 0, used = {}, told = {} } = JSON.parse(text) as Partial<ToolState>;
  return { ...emptyToolState(), total: total ?? 0, failed: failed ?? 0, mycoCalls: mycoCalls ?? 0, nested: nested ?? 0,
    last: last ?? null, evidenceReady: evidenceReady === true, scripts, used, told };
}

/** Session-wide deltas: the uses of declared tools, and the breakdown by tool for harnesses that declare script calls. */
export function sessionStatistics(changes: readonly { record: DocRecord; held: DocRecord | null }[]): ToolState | null {
  const tools = new Map<string, number>(), used = new Map<string, number>();
  let scripts = 0;
  const add = (record: DocRecord | null, sign: 1 | -1) => {
    for (const { tool } of record === null ? [] : otherActionsAdded(record)) used.set(tool, (used.get(tool) ?? 0) + sign);
    if (record?.tool_role === undefined) return;
    const contribution = toolContribution(record);
    scripts += sign * contribution.scripts;
    if (contribution.calls === 0) return;
    const name = String(record.tool_name ?? 'unknown');
    tools.set(name, (tools.get(name) ?? 0) + sign * contribution.calls);
  };
  for (const { record, held } of changes) {
    add(held, -1);
    add(record, 1);
  }
  const deltas = (counts: Map<string, number>) => [...counts].filter(([, count]) => count !== 0);
  const state = { ...emptyToolState(), scripts, tools: deltas(tools), used: Object.fromEntries(deltas(used)) };
  return scripts === 0 && state.tools.length === 0 && Object.keys(state.used).length === 0 ? null : state;
}
