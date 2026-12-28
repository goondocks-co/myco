/**
 * Git's verdict on a repository its files leave to git, asked once and kept under the member home
 * (`member/git-verdict.ts`, #1561): a repository whose owner the files cannot match with the user (every one on
 * Windows, stood in for here by an owner that cannot be read), or whose config changes what the files say.
 *
 * Git is asked once; later asks re-read the files and the key and ask none, and answer what git answered. Any change
 * to the key asks git again, as does a kept verdict that cannot be read or does not parse. Only a work tree git
 * accepted is kept.
 */
import { describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repoVerdict, verdictsDir, type GitVerdictDeps } from '@myco/member/git-verdict.js';
import { readRepoHead, UNUSUAL } from '@myco/utils/git-files.js';
import { runGitAnswer } from '@myco/utils/git.js';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.ts';

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const base = (): string => removeWhenTestsEnd(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-git-verdict-'))));

const VERDICT_QUERY = ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'];
function record(args: string[], asked: string[][], all: string[][]): void {
  all.push(args);
  if (args.join(' ') === VERDICT_QUERY.join(' ')) asked.push(args);
}

function setup(init: (r: string) => void = () => {}) {
  const dir = base();
  const r = path.join(dir, 'r');
  fs.mkdirSync(r);
  git(r, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(r, 'a.txt'), 'a\n');
  git(r, 'add', 'a.txt');
  git(r, ...IDENTITY, 'commit', '-q', '-m', 'a');
  init(r);
  const mycoHome = path.join(dir, 'home');
  fs.mkdirSync(path.join(mycoHome, 'member'), { recursive: true, mode: 0o700 });
  /** The verdict queries git was asked; `all`, every question. */
  const asked: string[][] = [];
  const all: string[][] = [];
  const env = { HOME: path.join(dir, 'user') };
  const deps: GitVerdictDeps = {
    mycoHome,
    uid: () => null,
    askGit: (args, cwd) => { record(args, asked, all); return runGitAnswer(args, cwd); },
  };
  const verdict = (cwd = r) => repoVerdict(cwd, env, deps);
  const kept = () => fs.readdirSync(verdictsDir(mycoHome)).map((name) => path.join(verdictsDir(mycoHome), name));
  return { dir, r, mycoHome, asked, all, env, deps, verdict, kept };
}

describe('git\'s verdict on a repository whose owner the files cannot match', () => {
  it('is asked of git once, then kept: a later ask starts no git and answers the same', () => {
    const { r, asked, verdict } = setup();
    const sub = path.join(r, 'pkg');
    fs.mkdirSync(sub);
    for (const cwd of [r, sub]) {
      asked.length = 0;
      const first = verdict(cwd);
      expect(asked.length).toBe(1);
      expect(first).toEqual({
        from: 'git',
        top: git(cwd, 'rev-parse', '--show-toplevel'),
        root: path.resolve(cwd, git(cwd, 'rev-parse', '--git-common-dir'), '..'),
        commonDir: path.resolve(cwd, git(cwd, 'rev-parse', '--git-common-dir')),
        layout: { top: r, gitDir: path.join(r, '.git'), commonDir: path.join(r, '.git') },
      });
      expect(verdict(cwd)).toEqual(first);
      expect(verdict(cwd)).toEqual(first);
      expect(asked.length).toBe(1);
    }
    // Confirmed, the layout's HEAD is read from its files.
    const v = verdict();
    if (v === null || v === UNUSUAL || v.layout === null) throw new Error('no confirmed layout');
    expect(readRepoHead(v.layout)).toEqual({ branch: 'main', headSha: git(r, 'rev-parse', 'HEAD') });
  });

  it('is asked of git again once the config, HEAD or the .git entry changes', () => {
    const { r, asked, verdict } = setup();
    const changes: Array<[string, () => void]> = [
      ['.git/config', () => git(r, 'config', 'myco.test', 'x')],
      ['HEAD', () => git(r, 'checkout', '-q', '-b', 'other')],
      ['the .git entry', () => { const t = new Date(Date.now() + 60_000); fs.utimesSync(path.join(r, '.git'), t, t); }],
    ];
    for (const [what, change] of changes) {
      verdict();
      asked.length = 0;
      change();
      verdict();
      expect({ what, asked: asked.length }).toEqual({ what, asked: 1 });
      verdict();
      expect({ what, asked: asked.length }).toEqual({ what, asked: 1 });
    }
  });

  it.skipIf(process.platform === 'win32')('asks git when the kept verdict is open to other users', () => {
    const { asked, verdict, kept } = setup();
    verdict();
    fs.chmodSync(kept()[0], 0o644);
    asked.length = 0;
    verdict();
    expect(asked.length).toBe(1);
  });

  it('keeps nothing that is not a work tree git accepted: a refusal is asked every time', () => {
    const { r, asked, env, deps, mycoHome } = setup();
    const refusing: GitVerdictDeps = { ...deps, askGit: (args) => { record(args, asked, []); throw new Error('fatal: detected dubious ownership'); } };
    expect(repoVerdict(r, env, refusing)).toBe(UNUSUAL);
    expect(repoVerdict(r, env, refusing)).toBe(UNUSUAL);
    expect(asked.length).toBe(2);
    expect(fs.existsSync(verdictsDir(mycoHome))).toBe(false);
  });
});
