/**
 * What to start for an agent on Windows, which starts only `.exe` and `.com` files itself. npm installs an agent as a
 * command file (`codex.cmd`) that names the agent's own script or program, and that is started here, with literal
 * arguments and no command prompt between.
 */
import fs from 'node:fs';
import path from 'node:path';
import { abortable } from './abortable.js';
import { findProgram } from './find-program.js';

const COMMAND_FILE = /\.(cmd|bat)$/i;
const SCRIPT = /\.[cm]?js$/i;
/** A path beside the command file, as npm (`%dp0%`) and pnpm (`%~dp0`) write it. */
const BESIDE = /"%(?:~dp0|dp0%)\\?([^"%]+)"/gi;

/** The program a command file's text names beside it, or undefined where it names none this can start. */
function namedIn(file: string, text: string): string | undefined {
  const named = [...text.matchAll(BESIDE)].map(match => match[1]!).filter(name => !/(^|\\)node\.exe$/i.test(name)).at(-1);
  const program = named === undefined ? undefined : path.join(path.dirname(file), ...named.split('\\'));
  return program === undefined || COMMAND_FILE.test(program) ? undefined : program;
}
const cannotTell = (file: string): string => `Myco can't tell which program ${file} starts. Install the agent with its own installer or with npm.`;

/** The script or program a package manager's command file starts, or `file` itself where it is no command file. */
export function programNamedBy(file: string): string {
  if (!COMMAND_FILE.test(file)) return file;
  const program = namedIn(file, fs.readFileSync(file, 'utf8'));
  if (program === undefined || !fs.existsSync(program)) throw new Error(cannotTell(file));
  return program;
}

/** Why the agent found at `file` can't be started, or null where it can, for a process with other work to do. Throws where it was not read in time, which says nothing of the agent. */
export async function startRefusal(file: string, signal: AbortSignal): Promise<string | null> {
  if (!COMMAND_FILE.test(file)) return null;
  return abortable(signal, async () => {
    const program = namedIn(file, await fs.promises.readFile(file, { encoding: 'utf8', signal }));
    const there = program !== undefined && await fs.promises.access(program).then(() => true, () => false);
    return there ? null : cannotTell(file);
  }).catch((error: unknown) => {
    if (signal.aborted) throw error;
    return `Myco can't read ${file}, which starts the agent: ${error instanceof Error ? error.message : String(error)}`;
  });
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
