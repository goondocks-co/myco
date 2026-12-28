/**
 * A repository's identity read from git's own files (`utils/git-files.ts`) answers what git answers (#1561).
 *
 * For each layout, from the top, a subdirectory and a path reached through a symlink: the project root
 * (`--git-common-dir`'s parent, as `project-root.ts` resolves it), the work tree's top (`--show-toplevel`), the
 * branch and commit `HEAD` stands on (`rev-parse HEAD --abbrev-ref HEAD`), and whether the directory is
 * a repository at all, each against git's own answer. The plain layouts are decided from the files alone; the rest
 * fall back to git, and answer the same.
 */
import { describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveMemberProjectRoot } from '@myco/member/credential.js';
import { silentRepository } from '@myco/member/auto-join.js';
import { gitHead } from '@myco/member/git-facts.js';
import { isSafeProjectRoot, resolveMainRepoRoot, resolveWorktreeRoot } from '@myco/project-root.js';
import { canonicalPath, resolveRepositoryRoot, readRepoLayout, UNUSUAL } from '@myco/utils/git-files.js';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.ts';

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const tryGit = (cwd: string, ...args: string[]): string | undefined => { try { return git(cwd, ...args); } catch { return undefined; } };

const base = (): string => removeWhenTestsEnd(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-git-files-'))));

function repo(dir: string, init: string[] = []): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main', ...init);
  return dir;
}
function commit(dir: string, name = 'a.txt'): void {
  fs.writeFileSync(path.join(dir, name), `${name}\n`);
  git(dir, 'add', name);
  git(dir, ...IDENTITY, 'commit', '-q', '-m', name);
}

function submodule(superproject: string, name: string): string {
  const gitDir = path.join(superproject, '.git', 'modules', name);
  fs.mkdirSync(path.dirname(gitDir), { recursive: true });
  const top = repo(path.join(superproject, name), ['--separate-git-dir', gitDir]);
  fs.writeFileSync(path.join(top, '.git'), `gitdir: ${path.relative(top, gitDir).replaceAll('\\', '/')}\n`);
  git(top, 'config', 'core.worktree', path.relative(gitDir, top).replaceAll('\\', '/'));
  commit(top);
  const sha = git(top, 'rev-parse', 'HEAD');
  git(superproject, 'config', '-f', '.gitmodules', `submodule.${name}.path`, name);
  git(superproject, 'config', '-f', '.gitmodules', `submodule.${name}.url`, `./${name}`);
  git(superproject, 'config', `submodule.${name}.url`, top);
  git(superproject, 'add', '.gitmodules');
  git(superproject, 'update-index', '--add', '--cacheinfo', `160000,${sha},${name}`);
  expect(git(superproject, 'submodule', 'status', '--', name)).toBe(`${sha} ${name} (heads/main)`);
  expect(canonicalPath(git(top, 'rev-parse', '--show-toplevel'))).toBe(canonicalPath(top));
  return top;
}

/** What git says from `cwd`, in the shapes the member uses. */
function gitSays(cwd: string) {
  const common = tryGit(cwd, 'rev-parse', '--git-common-dir');
  const branch = tryGit(cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
  const sha = branch === undefined ? undefined : tryGit(cwd, 'rev-parse', 'HEAD');
  return {
    root: common === undefined ? cwd : path.resolve(cwd, common, '..'),
    top: tryGit(cwd, 'rev-parse', '--show-toplevel') ?? null,
    head: branch === undefined ? {} : { branch, ...(sha !== undefined && /^[0-9a-f]{40}$/.test(sha) ? { headSha: sha } : {}) },
    repository: common !== undefined,
  };
}
const memberSays = (cwd: string) => ({ root: resolveMainRepoRoot(cwd), top: resolveWorktreeRoot(cwd), head: gitHead(cwd), repository: isSafeProjectRoot(cwd, {}) });

describe('a repository read from its own files', () => {

  it.skipIf(process.platform === 'win32')('answers as git does through a symlink leading out of the work tree: to a plain folder, and into another repository', () => {
    const d = base();
    const r = repo(path.join(d, 'r'));
    commit(r);
    const plain = path.join(d, 'plain');
    fs.mkdirSync(plain);
    const other = repo(path.join(d, 'other'));
    commit(other);
    fs.mkdirSync(path.join(other, 'sub'));
    fs.symlinkSync(plain, path.join(r, 'to-plain'));
    fs.symlinkSync(path.join(other, 'sub'), path.join(r, 'to-other'));
    for (const cwd of [path.join(r, 'to-plain'), path.join(r, 'to-other')]) {
      expect({ cwd, ...memberSays(cwd) }).toEqual({ cwd, ...gitSays(cwd) });
      expect({ cwd, read: readRepoLayout(cwd, {}) }).toEqual({ cwd, read: UNUSUAL });
    }
  });

  it.skipIf(process.platform === 'win32')('asks git about a repository another user owns: its work tree, or its git directory', () => {
    const r = repo(path.join(base(), 'r'));
    commit(r);
    const mine = process.getuid!();
    expect(readRepoLayout(r, {}, { uid: () => mine })).not.toBe(UNUSUAL);
    expect(readRepoLayout(r, {}, { uid: () => mine + 1 })).toBe(UNUSUAL);
    // The work tree is the user's and the git directory another's, or the other way round: git refuses either.
    const owner = (other: string) => (dir: string) => (dir === other ? mine + 1 : mine);
    expect(readRepoLayout(r, {}, { uid: () => mine, ownerOf: owner(path.join(r, '.git')) })).toBe(UNUSUAL);
    expect(readRepoLayout(r, {}, { uid: () => mine, ownerOf: owner(r) })).toBe(UNUSUAL);
    // A linked worktree's `.git` file, which git checks as well.
    const wt = path.join(path.dirname(r), 'wt');
    git(r, 'worktree', 'add', '-q', wt, '-b', 'wt');
    expect(readRepoLayout(wt, {}, { uid: () => mine })).not.toBe(UNUSUAL);
    expect(readRepoLayout(wt, {}, { uid: () => mine, ownerOf: owner(path.join(wt, '.git')) })).toBe(UNUSUAL);
  });

  it.skipIf(process.platform === 'win32')('discovers from the physical cwd when a symlink crosses a device boundary', () => {
    const parent = base();
    const r = repo(path.join(parent, 'r'));
    const sub = path.join(r, 'sub');
    const link = path.join(parent, 'link');
    fs.mkdirSync(sub);
    fs.symlinkSync(sub, link);
    const deviceOf = (dir: string) => dir === parent ? 1 : 2;
    expect(readRepoLayout(link, {}, { deviceOf })).toMatchObject({ top: r });
    expect(readRepoLayout(sub, {}, { deviceOf })).toMatchObject({ top: r });
  });
});

describe('member repository identity', () => {
  it('keeps sibling submodules and a separate git directory as distinct work trees', () => {
    const d = base();
    const superproject = repo(path.join(d, 'super')); commit(superproject);
    for (const name of ['sub', 'sub2']) {
      const top = submodule(superproject, name);
      fs.mkdirSync(path.join(top, 'src'));
      expect(resolveRepositoryRoot(path.join(top, 'src'), [], {})).toBe(top);
      expect(resolveMemberProjectRoot(path.join(top, 'src'))).toBe(top);
    }
    const separate = repo(path.join(d, 'separate'), ['--separate-git-dir', path.join(d, 'store.git')]);
    commit(separate);
    expect(resolveRepositoryRoot(separate, [], {})).toBe(separate);
    expect(resolveMemberProjectRoot(separate)).toBe(separate);
  });

  it('uses the live Git verdict when environment steering leaves discovery undecided', () => {
    const d = base(); const main = repo(path.join(d, 'main')); commit(main);
    const wt = path.join(d, 'wt'); git(main, 'worktree', 'add', '-q', wt, '-b', 'wt');
    const sub = path.join(wt, 'src'); fs.mkdirSync(sub);
    for (const [name, value] of [['GIT_INDEX_FILE', path.join(d, 'custom-index')], ['GIT_DIR', path.join(main, '.git')]]) {
      const held = process.env[name];
      process.env[name] = value;
      try {
        expect(readRepoLayout(sub)).toBe(UNUSUAL);
        expect(resolveMemberProjectRoot(sub)).toBe(gitSays(sub).root);
        expect(silentRepository(sub, { mycoHome: path.join(d, 'myco'), env: { ...process.env, MYCO_TEMPORARY_FOLDERS: path.join(d, 'elsewhere') } })).toBe(false);
      } finally {
        if (held === undefined) delete process.env[name]; else process.env[name] = held;
      }
    }
  });
});
