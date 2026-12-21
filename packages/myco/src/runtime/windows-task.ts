import path from 'node:path';
import { SaxesParser } from 'saxes';
import { windowsArgument } from './windows-argument.js';
import { literalPath, serviceArguments, serviceFolder, windowsFolders, type ServiceAction } from './service-arguments.js';

export interface WindowsAction extends ServiceAction {
  binaryPath: string;
  legacy: boolean;
}

function windowsCommand(home: string, folders: readonly string[], args: readonly string[]): string[] {
  return ['--home', home, ...folders.flatMap(folder => ['--path', folder]), '--', ...args];
}

const program = (file: string) => literalPath(file) && /^myco(?:\.exe)?$/i.test(path.win32.basename(file));

export function writeWindowsAction(binaryPath: string, home: string, pathEnv: string, args: readonly string[]): string {
  const folders = windowsFolders(pathEnv);
  const words = windowsCommand(home, folders, args);
  if (!program(binaryPath)) throw new Error('Invalid Windows service program ' + JSON.stringify(binaryPath) +
    '. Run the install from an absolute myco.exe path without %, quotes or control characters.');
  if (!literalPath(home)) throw new Error('Invalid Windows service home ' + JSON.stringify(home) +
    '. Set MYCO_HOME to an absolute path without %, quotes or control characters and retry.');
  const invalid = folders.find(folder => !serviceFolder(folder));
  if (invalid !== undefined) throw new Error('Invalid Windows service PATH directory ' + JSON.stringify(invalid) +
    '. Use an absolute directory without ;, %, quotes or control characters and retry.');
  if (!serviceArguments(words)) throw new Error('Invalid Windows service arguments ' + JSON.stringify(args.map(arg =>
    arg.replace(/^(https?:\/\/)[^/]*@/i, '$1[redacted]@').replace(/([?#]).*$/, '$1[redacted]'))) +
    '. Reinstall with myco server install --target local or myco runner install --server <origin> using only the scheme, host and optional port.');
  return ['service-run', ...words].map(windowsArgument).join(' ');
}

/** Only the quoted assignments, program and redirects emitted by the command-processor unit. */
function legacyAction(command: string, defaultServerHome?: string): WindowsAction | null {
  const match = /^\/c "set "PATH=([^"]+)" && (?:set "MYCO_HOME=([^"]+)" && )?(.+) >> ("[^"]+"|[^\s"&|<>]+) 2>> ("[^"]+"|[^\s"&|<>]+)"$/.exec(command);
  if (!match || !match[1]!.endsWith(';%PATH%') || /[%!\r\n]/.test(command.replace(';%PATH%', ''))) return null;
  const tokens = match[3]!.match(/"[^"]+"|[^\s"&|<>]+/g);
  if (!tokens || tokens.join(' ') !== match[3]) return null;
  const [binaryPath, ...args] = tokens.map(word => word.replace(/^"|"$/g, ''));
  if (!binaryPath || !program(binaryPath)) return null;
  const home = match[2] ?? defaultServerHome;
  if (!home) return null;
  const unit = serviceArguments(windowsCommand(home, windowsFolders(match[1]!), args));
  if (!match[2] && unit?.role !== 'server') return null;
  return unit && { ...unit, binaryPath, legacy: true };
}

function action(binaryPath: string, command: string, defaultServerHome?: string): WindowsAction | null {
  if (binaryPath.toLowerCase() === 'cmd.exe') return legacyAction(command, defaultServerHome);
  if (!program(binaryPath)) return null;
  const tokens = command.match(/"[^"]*"|[^\s"]+/g);
  if (!tokens || tokens.shift() !== 'service-run') return null;
  const words = tokens.map(word => word.startsWith('"') ? word.slice(1, -1).replace(/(\\+)$/, slashes => slashes.slice(slashes.length / 2)) : word);
  if (['service-run', ...words].map(windowsArgument).join(' ') !== command) return null;
  const unit = serviceArguments(words);
  return unit && { ...unit, binaryPath, legacy: false };
}

/** One task, one Exec, one program and argument string. XML entities are decoded once. */
export function readWindowsAction(xml: string, defaultServerHome?: string): WindowsAction | null {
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
  return invalid ? null : action(command, args, defaultServerHome);
}
