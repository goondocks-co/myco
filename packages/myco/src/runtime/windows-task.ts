import path from 'node:path';
import { SaxesParser } from 'saxes';
import { windowsArgument } from './windows-argument.js';
import { literalPath, serviceArguments, windowsFolders, type ServiceAction } from './service-arguments.js';

export interface WindowsAction extends ServiceAction {
  binaryPath: string;
  legacy: boolean;
}

function windowsCommand(home: string, folders: readonly string[], args: readonly string[]): string[] {
  return ['--home', home, ...folders.flatMap(folder => ['--path', folder]), '--', ...args];
}

const program = (file: string) => literalPath(file) && /^myco(?:\.exe)?$/i.test(path.win32.basename(file));

export function writeWindowsAction(binaryPath: string, home: string, pathEnv: string, args: readonly string[]): string {
  const words = windowsCommand(home, windowsFolders(pathEnv), args);
  if (!program(binaryPath) || !serviceArguments(words)) throw new Error('Invalid Windows service program, home, path or arguments');
  return ['service-run', ...words].map(windowsArgument).join(' ');
}

/** Only the quoted assignments, program and redirects emitted by the command-processor unit. */
function legacyAction(command: string): WindowsAction | null {
  const match = /^\/c "set "PATH=([^"]+)" && set "MYCO_HOME=([^"]+)" && (.+) >> ("[^"]+"|[^\s"&|<>]+) 2>> ("[^"]+"|[^\s"&|<>]+)"$/.exec(command);
  if (!match || !match[1]!.endsWith(';%PATH%') || /[%!\r\n]/.test(command.replace(';%PATH%', ''))) return null;
  const tokens = match[3]!.match(/"[^"]+"|[^\s"&|<>]+/g);
  if (!tokens || tokens.join(' ') !== match[3]) return null;
  const [binaryPath, ...args] = tokens.map(word => word.replace(/^"|"$/g, ''));
  if (!binaryPath || !program(binaryPath)) return null;
  const unit = serviceArguments(windowsCommand(match[2]!, windowsFolders(match[1]!), args));
  return unit && { ...unit, binaryPath, legacy: true };
}

function action(binaryPath: string, command: string): WindowsAction | null {
  if (binaryPath.toLowerCase() === 'cmd.exe') return legacyAction(command);
  if (!program(binaryPath)) return null;
  const tokens = command.match(/"[^"]*"|[^\s"]+/g);
  if (!tokens || tokens.shift() !== 'service-run') return null;
  const words = tokens.map(word => word.startsWith('"') ? word.slice(1, -1).replace(/(\\+)$/, slashes => slashes.slice(slashes.length / 2)) : word);
  if (['service-run', ...words].map(windowsArgument).join(' ') !== command) return null;
  const unit = serviceArguments(words);
  return unit && { ...unit, binaryPath, legacy: false };
}

/** One task, one Exec, one program and argument string. XML entities are decoded once. */
export function readWindowsAction(xml: string): WindowsAction | null {
  const parser = new SaxesParser({ xmlns: true });
  const stack: string[] = [];
  let command = '', args = '', invalid = false;
  const fields = new Set<string>();
  parser.on('doctype', () => { invalid = true; });
  parser.on('opentag', tag => {
    stack.push(tag.local);
    if (tag.uri !== 'http://schemas.microsoft.com/windows/2004/02/mit/task' || stack[0] !== 'Task') invalid = true;
    if (stack[1] !== 'Actions') return;
    const key = stack.join('/');
    if (fields.has(key) || !['Task/Actions', 'Task/Actions/Exec', 'Task/Actions/Exec/Command', 'Task/Actions/Exec/Arguments'].includes(key)) invalid = true;
    fields.add(key);
  });
  parser.on('closetag', () => { stack.pop(); });
  parser.on('text', value => {
    if (stack[1] !== 'Actions') return;
    if (stack[3] === 'Command') command += value;
    else if (stack[3] === 'Arguments') args += value;
    else if (value.trim()) invalid = true;
  });
  parser.on('cdata', () => { invalid = true; });
  parser.on('error', () => { invalid = true; });
  parser.write(xml).close();
  return invalid ? null : action(command, args);
}
