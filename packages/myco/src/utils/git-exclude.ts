import fs from 'node:fs';
import path from 'node:path';
import { runGitAnswer } from '@myco/utils/git.js';
import { pathWithin } from '@myco/utils/path-within.js';

/** Ignore a machine-local file in Git's clone-local exclude file. Non-repositories need no entry. */
export function ensureGitIgnored(projectRoot: string, targetPath: string): void {
  const relativeToProject = pathWithin(projectRoot, targetPath);
  if (relativeToProject === null) {
    throw new Error(`Cannot exclude a path outside ${projectRoot}: ${targetPath}`);
  }
  let top: string;
  let excludeFile: string;
  try {
    top = runGitAnswer(['rev-parse', '--show-toplevel'], projectRoot);
    excludeFile = path.resolve(projectRoot, runGitAnswer(['rev-parse', '--git-path', 'info/exclude'], projectRoot));
  } catch {
    return;
  }
  const relative = pathWithin(fs.realpathSync(top), path.resolve(fs.realpathSync(projectRoot), relativeToProject))?.split(path.sep).join('/');
  if (relative === undefined) {
    throw new Error(`Cannot exclude a path outside ${projectRoot}: ${targetPath}`);
  }
  const pattern = '/' + relative.replace(/[\\*?[\]#! ]/g, '\\$&');
  let existing = '';
  try { existing = fs.readFileSync(excludeFile, 'utf-8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (existing.split('\n').some((line) => line.trim() === pattern)) return;
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  fs.appendFileSync(excludeFile, `${existing.length > 0 && !existing.endsWith('\n') ? '\n' : ''}${pattern}\n`, 'utf-8');
}
