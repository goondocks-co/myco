/** A call in, the action it is out: the one place that says whose call a call is. */
import { callArguments, namedCall, toolOnServer, type NamedCall } from './calls.js';
import type { ToolAction, ToolDeclaration } from './contract.js';
import { DECLARATIONS } from './declarations/index.js';

const TOOL_NAME = /^[a-z][a-z0-9_]*$/;
/** The most of an action's or an operation's name that is kept. */
const NAME_CHARS = 64;

function actionName(call: NamedCall, { servers, toolPrefix }: ToolDeclaration): string | null {
  if (call.server !== null && !servers.includes(call.server)) return null;
  const onServer = servers.map((server) => toolOnServer(call.name, server)).find((name) => name !== null);
  const name = onServer ?? (call.server !== null || toolPrefix !== undefined ? call.name : null);
  return name !== null && TOOL_NAME.test(name) && (toolPrefix === undefined || name.startsWith(toolPrefix) && name.length > toolPrefix.length) ? name : null;
}

/** What `toolName` was called for, by the declaration it belongs to; null for a call of a tool nobody declared. */
export function recognise(toolName: string, input: unknown, declarations: readonly ToolDeclaration[] = DECLARATIONS): ToolAction | null {
  const call = namedCall(toolName, input);
  if (call === null) return null;
  for (const declaration of declarations) {
    const action = actionName(call, declaration);
    if (action === null) continue;
    const operation = declaration.operationField === undefined ? undefined : callArguments(call.input)?.[declaration.operationField];
    return { tool: declaration.id, action: action.slice(0, NAME_CHARS), operation: typeof operation === 'string' ? operation.slice(0, NAME_CHARS) : null };
  }
  return null;
}

/** The two fields a call of Myco's own is stored with. */
export function mycoCallFields(toolName: string, input: unknown): { mycoTool?: string; mycoOp?: string } {
  const action = recognise(toolName, input);
  return action?.tool !== 'myco' ? {} : { mycoTool: action.action, ...(action.operation === null ? {} : { mycoOp: action.operation }) };
}
