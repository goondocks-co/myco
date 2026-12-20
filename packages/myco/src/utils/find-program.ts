/**
 * Where a program is on the search path, read from the folders themselves: no `which` or `where` is started for it.
 * An agent is looked for in every helper pass, and on Windows each program start is a console and a virus scan.
 */
import fs from 'node:fs';
import { abortable } from './abortable.js';

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

/**
 * Every file `name` can mean, in the order they are tried. On Windows a name matches any extension `PATHEXT` lists
 * before itself, unless it already ends in one. A folder is joined as it is written: the system follows its links
 * before its `..`, so a path tidied here could name another file than the one a start by name runs.
 */
function* candidates(name: string, env: NodeJS.ProcessEnv, windows: boolean): Generator<string> {
  // Windows names variables without regard to case, and a copy of the environment keeps the spelling it was given.
  const value = (key: string): string | undefined => env[key] ?? (windows ? Object.entries(env).find(([held]) => held.toUpperCase() === key)?.[1] : undefined);
  const listed = windows ? (value('PATHEXT') || DEFAULT_PATHEXT).split(';').filter(Boolean) : [];
  const extensions = listed.some(extension => name.toLowerCase().endsWith(extension.toLowerCase())) ? ['', ...listed] : [...listed, ''];
  const folders = (windows ? /[\\/]/ : /\//).test(name) ? ['']
    : (value('PATH') ?? '').split(windows ? ';' : ':').map(folder => windows ? folder.replace(/^"(.*)"$/, '$1') : folder).filter(Boolean).map(folder => `${folder}${windows ? '\\' : '/'}`);
  for (const folder of folders) for (const extension of extensions) yield `${folder}${name}${extension}`;
}

/** The first `name` a program given `env` would find, or null. */
export function findProgram(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const windows = process.platform === 'win32';
  for (const file of candidates(name, env, windows)) {
    try {
      if (!fs.statSync(file).isFile()) continue;
      if (!windows) fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch { /* not there, or not this user's to run */ }
  }
  return null;
}

/** `findProgram` for a process with other work to do: a folder slow to answer holds nothing up, and null once `signal` aborts. */
export async function findProgramAsync(name: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string | null> {
  const windows = process.platform === 'win32';
  return abortable(signal, async () => {
    for (const file of candidates(name, env, windows)) {
      if (signal.aborted) break;
      try {
        if (!(await fs.promises.stat(file)).isFile()) continue;
        if (!windows) await fs.promises.access(file, fs.constants.X_OK);
        return file;
      } catch { /* not there, or not this user's to run */ }
    }
    return null;
  }).catch(() => null);
}
