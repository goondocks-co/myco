/**
 * Where a program is on the search path, read from the folders themselves: no `which` or `where` is started for it.
 * An agent is looked for in every helper pass, and on Windows each program start is a console and a virus scan.
 */
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

function runnable(file: string, windows: boolean): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!windows) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

/** The first `name` a program given `env` would find, or null. On Windows a name without its extension matches any `PATHEXT` lists, then itself. */
export function findProgram(name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const windows = platform === 'win32';
  // Windows names variables without regard to case, and a copy of the environment keeps the spelling it was given.
  const value = (key: string): string | undefined => env[key] ?? (windows ? Object.entries(env).find(([held]) => held.toUpperCase() === key)?.[1] : undefined);
  const extensions = windows ? [...(value('PATHEXT') || DEFAULT_PATHEXT).split(';').filter(Boolean), ''] : [''];
  const folders = /[\\/]/.test(name) ? [''] : (value('PATH') ?? '').split(windows ? ';' : ':').map(folder => windows ? folder.replace(/^"(.*)"$/, '$1') : folder).filter(Boolean);
  for (const folder of folders) {
    for (const extension of extensions) {
      const file = path.join(folder, `${name}${extension}`);
      if (runnable(file, windows)) return file;
    }
  }
  return null;
}
