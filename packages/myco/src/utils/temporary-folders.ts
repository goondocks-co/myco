import os from 'node:os';
import path from 'node:path';
import { canonicalPath } from './git-files.js';
import { pathWithin } from './path-within.js';

/** The configured temporary folders, or the system temporary folders. */
export function temporaryFolders(env: NodeJS.ProcessEnv = process.env): string[] {
  const named = env.MYCO_TEMPORARY_FOLDERS;
  if (named !== undefined && named.length > 0) return named.split(path.delimiter).filter((dir) => dir.length > 0);
  return [os.tmpdir(), env.TMPDIR, '/tmp', '/private/tmp', '/var/folders', '/private/var/folders']
    .filter((dir): dir is string => typeof dir === 'string' && dir.length > 0);
}

/** Per-user cache folders used for tool scratch on Unix-like systems. */
export function cacheFolders(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (process.platform === 'win32') return [];
  const xdg = env.XDG_CACHE_HOME;
  const cache = xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.cache');
  return process.platform === 'darwin' ? [cache, path.join(home, 'Library', 'Caches')] : [cache];
}

/** Agent scratchpads under temporary storage are excluded from project history. */
export function isAgentScratchDirectory(directory: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const recordedPaths = [path.resolve(directory), canonicalPath(directory)];
  return temporaryFolders(env).some((folder) => [path.resolve(folder), canonicalPath(folder)].some((root) => recordedPaths.some((recorded) => {
    const relative = pathWithin(root, recorded);
    return relative !== null
      && /(?:^|[\\/])claude-[^\\/]+[\\/](?:.*[\\/])?scratchpad(?:[\\/]|$)/.test(path.join(path.basename(root), relative));
  })));
}
