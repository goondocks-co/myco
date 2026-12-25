/**
 * What to start for an agent on Windows, which starts only `.exe` and `.com` files itself. npm installs an agent as a
 * command file (`codex.cmd`) that names the agent's own script or program, and that is started here, with literal
 * arguments and no command prompt between.
 */
import fs from 'node:fs';
import path from 'node:path';
import { findProgram } from './find-program.js';

const COMMAND_FILE = /\.(cmd|bat)$/i;
const SCRIPT = /\.[cm]?js$/i;
/** A path beside the command file, as npm (`%dp0%`) and pnpm (`%~dp0`) write it. */
const BESIDE = /"%(?:~dp0|dp0%)\\?([^"%]+)"/gi;

/** The script or program a package manager's command file starts, or `file` itself where it is no command file. */
export function programNamedBy(file: string): string {
  if (!COMMAND_FILE.test(file)) return file;
  const named = [...fs.readFileSync(file, 'utf8').matchAll(BESIDE)].map(match => match[1]!).filter(name => !/(^|\\)node\.exe$/i.test(name)).at(-1);
  const program = named === undefined ? undefined : path.join(path.dirname(file), ...named.split('\\'));
  if (program === undefined || COMMAND_FILE.test(program) || !fs.existsSync(program)) {
    throw new Error(`Myco can't tell which program ${file} starts. Install the agent with its own installer or with npm.`);
  }
  return program;
}

/** `command` and `args` as this platform can start them. */
export function startable(command: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env, windows = process.platform === 'win32'): { command: string; args: string[] } {
  if (!windows) return { command, args: [...args] };
  const found = path.isAbsolute(command) ? command : findProgram(command, env) ?? command;
  const program = programNamedBy(found);
  if (program === found && !SCRIPT.test(program)) return { command, args: [...args] };
  if (/\.(exe|com)$/i.test(program)) return { command: program, args: [...args] };
  // npm's command file takes the Node beside itself first.
  const beside = path.join(path.dirname(found), 'node.exe');
  return { command: fs.existsSync(beside) ? beside : findProgram('node.exe', env) ?? 'node.exe', args: [program, ...args] };
}
