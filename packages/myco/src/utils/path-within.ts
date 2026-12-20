import path from 'node:path';

/**
 * Where `target` lies in `folder`, as a path from it: empty for the folder itself, null for anything outside. By name
 * alone: a caller that minds links resolves both first. A name may begin with two dots, so only `..` itself leaves.
 */
export function pathWithin(folder: string, target: string, paths: Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'> = path): string | null {
  const relative = paths.relative(folder, target);
  return relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative) ? null : relative;
}
