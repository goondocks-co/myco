// The SQLite library `packages/myco/scripts/build-libsqlite3-target.sh` builds, found where this machine already has it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BUILDER = 'packages/myco/scripts/build-libsqlite3-target.sh';
const BUILT = 'packages/myco/vendor-src/libsqlite3';

/** `root`, then the main checkout it is a linked worktree of: where a machine keeps what it builds once. */
export function checkoutsOf(root: string): string[] {
  const common = execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  return [...new Set([path.resolve(root), path.dirname(common)])];
}

/** The library in `folder` that was compiled from `source`: every build of SQLite carries its source's id. */
function libraryOf(folder: string, source: string): string | null {
  const id = /^#define SQLITE_SOURCE_ID +"([^"]+)"/m.exec(fs.readFileSync(path.join(source, 'sqlite3.h'), 'utf8'))?.[1];
  if (id === undefined || !fs.existsSync(folder)) return null;
  const built = fs.readdirSync(folder).filter((name) => name.startsWith('libsqlite3.')).map((name) => path.join(folder, name));
  return built.find((file) => fs.readFileSync(file).includes(id)) ?? null;
}

/**
 * Where the SQLite source this checkout pins is, and the library built from it for `target` when one is named; null
 * where no place holds both. The builder keeps old sources and writes over the library, so a source alone does not say
 * which version the library beside it is. `kept` is one more folder to look in, after the checkouts.
 */
export function builtSqlite(root: string, target?: string, kept?: string): { directory: string; source: string; library: string | null } | null {
  const version = /^SQLITE_VERSION=(\d+)$/m.exec(fs.readFileSync(path.join(root, BUILDER), 'utf8'))?.[1];
  if (version === undefined) throw new Error(`${BUILDER} names no SQLITE_VERSION`);
  for (const directory of [...checkoutsOf(root).map((checkout) => path.join(checkout, BUILT)), ...(kept === undefined ? [] : [kept])]) {
    const source = path.join(directory, `sqlite-amalgamation-${version}`);
    if (!fs.existsSync(source)) continue;
    const library = target === undefined ? null : libraryOf(path.join(directory, target), source);
    if (target === undefined || library !== null) return { directory, source, library };
  }
  return null;
}
