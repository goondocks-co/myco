import crypto from 'node:crypto';
import path from 'node:path';

export const SERVER_ARGS = ['server', 'run', '--target', 'local'] as const;
export const UPDATE_FILE = 'update.json';
export const updateJournal = (home: string) => path.join(home, 'runner', UPDATE_FILE);
export const guardianId = (home: string) => crypto.createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 16);
export const executorLog = (kind: string, url: string) => kind + '-' + new URL(url).host.replace(/[^A-Za-z0-9.-]/g, '_');
export const guardianLog = (home: string) => 'runner-update-' + guardianId(home);
export const logFiles = (logDir: string, name: string) => ({
  outLog: path.join(logDir, name + '.log'), errLog: path.join(logDir, name + '.error.log'),
});

export function windowsFolders(pathEnv: string): string[] {
  return pathEnv.replace(/;%PATH%$/, '').split(';');
}

export function servicePath(folders: readonly string[], env = process.env): string {
  const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH');
  return [...folders, ...(key && env[key] ? [env[key]] : [])].join(';');
}

export interface ServiceAction {
  home: string;
  folders: string[];
  args: string[];
  role: 'server' | 'runner' | 'worker' | 'guardian';
  logName: string;
}

export const literalPath = (value: string) => path.win32.isAbsolute(value) && !/[%"\0\r\n]/.test(value);

export const serviceFolder = (folder: string) => literalPath(folder) && !folder.includes(';');

/** The only units allowed to select service logs and enter the CLI. */
export function serviceArguments(words: string[]): ServiceAction | null {
  const [option, home] = words;
  if (option !== '--home' || !home || !literalPath(home)) return null;
  const folders: string[] = [];
  let index = 2;
  while (words[index] === '--path') {
    const folder = words[index + 1];
    if (!folder || !serviceFolder(folder)) return null;
    folders.push(folder);
    index += 2;
  }
  if (words[index] !== '--') return null;
  const args = words.slice(index + 1);
  const base = { home, folders, args };
  if (args.length === SERVER_ARGS.length && SERVER_ARGS.every((value, i) => value === args[i])) {
    return { ...base, role: 'server', logName: 'server' };
  }
  if (args.length === 3 && args[0] === 'runner' && args[1] === '__apply-update' && args[2] === updateJournal(home)) {
    return { ...base, role: 'guardian', logName: guardianLog(home) };
  }
  const role = args[0];
  const url = args.at(-1);
  if (!url || /["\0\r\n]/.test(url) || args.at(-2) !== '--server' || !/^https?:\/\//.test(url) || !URL.canParse(url)) return null;
  if ((role === 'runner' && args.length === 4 && args[1] === 'run' && new URL(url).origin === url)
    || (role === 'worker' && args.length === 3 && !url.endsWith('/'))) {
    return { ...base, role, logName: executorLog(role, url) };
  }
  return null;
}
