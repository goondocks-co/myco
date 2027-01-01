/** A call in, the actions it is out: the one place that says whose call a call is. */
import { callArguments, namedCall, toolOnServer, type NamedCall } from './calls.js';
import { startedPrograms, type StartedProgram } from './commands.js';
import { OTHER_ACTION, type CallActivity, type ToolAction, type ToolDeclaration } from './contract.js';
import { DECLARATIONS } from './declarations/index.js';

const TOOL_NAME = /^[A-Za-z][\w.-]*$/;
/** The most of an action's or an operation's name that is kept. */
const NAME_CHARS = 64;
/** The most actions one command line counts as. */
const LINE_ACTIONS = 8;

function actionName(call: NamedCall, { recognise: { servers = [], toolPrefix }, show }: ToolDeclaration): string | null {
  if (call.server !== null && !servers.includes(call.server)) return null;
  const onServer = servers.map((server) => toolOnServer(call.name, server)).find((name) => name !== null);
  const name = onServer ?? (call.server !== null || toolPrefix !== undefined ? call.name : null);
  if (name === null || !TOOL_NAME.test(name)) return null;
  // `<server>-<tool>` may be a longer server's name: a tool with a `-` of its own is known by being declared.
  if (call.server === null && name.includes('-') && call.name.endsWith(`-${name}`) && !Object.keys(show?.actions ?? {}).some((action) => action.split(':')[0] === name)) return null;
  return (toolPrefix === undefined || name.startsWith(toolPrefix) && name.length > toolPrefix.length) ? name : null;
}

function serverAction({ id, recognise: { operationField } }: ToolDeclaration, name: string, input: unknown): ToolAction {
  const operation = operationField === undefined ? undefined : callArguments(input)?.[operationField];
  return { tool: id, action: name.slice(0, NAME_CHARS), operation: typeof operation === 'string' ? operation.slice(0, NAME_CHARS) : null };
}

/** What `toolName` was called for, by the declaration it belongs to; null for a call of a tool nobody declared. */
export function recognise(toolName: string, input: unknown, declarations: readonly ToolDeclaration[] = DECLARATIONS): ToolAction | null {
  const call = namedCall(toolName, input);
  if (call === null) return null;
  for (const declaration of declarations) {
    const name = actionName(call, declaration);
    if (name !== null) return serverAction(declaration, name, call.input);
  }
  return null;
}

function commandAction({ args }: StartedProgram, declaration: ToolDeclaration): ToolAction {
  const { recognise: { toolCommand, toolPrefix = '' }, show: { actions = {} } = {} } = declaration;
  const options = args.findIndex((arg) => arg.startsWith('-'));
  const words = options === -1 ? args : args.slice(0, options);
  const begins = (command: string) => command.split(' ').every((word, at) => words[at] === word);
  if (toolCommand !== undefined && begins(toolCommand.words)) {
    let at = toolCommand.words.split(' ').length;
    while (args[at]?.startsWith('-')) at += toolCommand.valued.includes(args[at]!) ? 2 : 1;
    const name = args[at] ?? '', input = args[args.indexOf(toolCommand.input) + 1 || args.length];
    const called = serverAction(declaration, name, input), declared = Object.keys(actions);
    // What stands on a command line is anyone's text: only names the declaration has are kept of it.
    if (declared.includes(`${name}:${called.operation}`)) return called;
    if (name.startsWith(toolPrefix) && declared.some((action) => action.split(':')[0] === name)) return { ...called, operation: null };
  }
  const action = Object.keys(actions).filter(begins).sort((a, b) => b.length - a.length)[0] ?? OTHER_ACTION;
  return { tool: declaration.id, action, operation: null };
}

/** What a command line was used for with declared tools. A text that only names one of them is no use of it. */
export function recogniseCommand(command: unknown, declarations: readonly ToolDeclaration[] = DECLARATIONS): CallActivity {
  const { programs, whole } = startedPrograms(command);
  const actions = programs.flatMap((started) => {
    const declaration = declarations.find(({ recognise: { commands } }) => commands?.includes(started.program));
    return declaration === undefined ? [] : [commandAction(started, declaration)];
  });
  return { actions: actions.slice(0, LINE_ACTIONS), shared: programs.length > 1 || !whole };
}

/** The two fields a call of Myco's own is stored with. */
export function mycoCallFields(toolName: string, input: unknown): { mycoTool?: string; mycoOp?: string } {
  const action = recognise(toolName, input);
  return action?.tool !== 'myco' ? {} : { mycoTool: action.action, ...(action.operation === null ? {} : { mycoOp: action.operation }) };
}
