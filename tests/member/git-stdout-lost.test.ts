/**
 * File-only member roots remain stable when Git output is unavailable.
 * Git-backed session facts, worktree plan paths and installer paths reject
 * empty answers from commands whose successful output cannot be empty.
 * The Git fixture drops stdout for armed invocations.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCredential, resolveMemberProjectRoot } from '@myco/member/credential.js';
import { gitFacts } from '@myco/member/git-facts.js';
import { unmemberedDir } from '@myco/member/no-membership.js';
import { registerTestMember } from './helpers/hooks.js';
import { installLostGit, type LostGit } from './helpers/lost-git.js';
import { tempMycoHome } from './helpers/server.js';

let git: LostGit;
let mycoHome: string;
let checkout: string;
const saved = { projectRoot: process.env.MYCO_PROJECT_ROOT, vaultDir: process.env.MYCO_VAULT_DIR, home: process.env.HOME, mycoHome: process.env.MYCO_HOME };
const stderrLines: string[] = [];
const origErr = process.stderr.write.bind(process.stderr);

const tempDir = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const realGit = (args: string[], cwd: string): string => execFileSync(git.realGit, args, { cwd, encoding: 'utf-8' });
const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];

/** One commit on `checkout`, so it has a HEAD and can hold a linked worktree. */
function commitOnce(): void {
  fs.writeFileSync(path.join(checkout, 'README.md'), 'one\n');
  realGit(['add', 'README.md'], checkout);
  realGit([...IDENTITY, 'commit', '-q', '-m', 'one'], checkout);
}

/** A linked worktree of `checkout`, outside it. */
function linkedWorktree(): string {
  commitOnce();
  const worktree = path.join(tempDir('myco-lost-git-wt-'), 'wt');
  realGit(['worktree', 'add', '-q', worktree], checkout);
  return worktree;
}

/** A capture hook's registry credential, resolved from `cwd`. */
function hookCredential(cwd: string) {
  registerTestMember({ mycoHome, token: 'mt_tok', projectId: 'proj_1', root: checkout });
  return resolveCredential('registry', { cwd, mycoHome, invokedBy: 'hook stop' });
}

const expectNoMissedCapture = (): void => {
  expect(stderrLines.join('')).not.toContain('no registry entry');
  expect(fs.existsSync(unmemberedDir(mycoHome))).toBe(false);
};

beforeEach(() => {
  git = installLostGit();
  delete process.env.MYCO_PROJECT_ROOT;
  delete process.env.MYCO_VAULT_DIR;
  mycoHome = tempMycoHome();
  checkout = tempDir('myco-lost-git-checkout-');
  realGit(['init', '-q', checkout], checkout);
  // Included config exercises Git-backed facts and installer discovery.
  realGit(['config', 'include.path', 'absent.gitconfig'], checkout);
  stderrLines.length = 0;
  (process.stderr as unknown as { write: (c: unknown) => boolean }).write = ((c: unknown) => { stderrLines.push(String(c)); return true; }) as never;
});
afterEach(() => {
  (process.stderr as unknown as { write: unknown }).write = origErr;
  git.restore();
  for (const [key, value] of [['MYCO_PROJECT_ROOT', saved.projectRoot], ['MYCO_VAULT_DIR', saved.vaultDir], ['HOME', saved.home], ['MYCO_HOME', saved.mycoHome]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

describe('a git stdout lost in transit', () => {
  it('does not move the project root to the checkout\'s parent', () => {
    git.loseNext(1);
    expect(resolveMemberProjectRoot(checkout)).toBe(checkout);
    expect(git.armsLeft()).toBe(1);
  });

  it.each(['the checkout', 'a subdirectory', 'a linked worktree'])('resolves a capture hook\'s registry credential from %s and records no missed capture', (from) => {
    const at = from === 'the checkout' ? checkout : from === 'a subdirectory' ? path.join(checkout, 'pkg', 'src') : linkedWorktree();
    fs.mkdirSync(at, { recursive: true });
    if (from === 'the checkout') git.loseNext(1); else git.loseNext(1, '--git-common-dir');
    const credential = hookCredential(at);
    expect(git.armsLeft()).toBe(1);
    expect(credential).toMatchObject({ root: checkout, projectId: 'proj_1' });
    expectNoMissedCapture();
  });

  it('keeps every git fact a session carries when one answer is lost', async () => {
    commitOnce();
    realGit(['remote', 'add', 'origin', 'https://example.com/team/repo.git'], checkout);
    const facts = await gitFacts(checkout);
    expect(facts).toEqual({ branch: expect.any(String), remote: 'https://example.com/team/repo.git', headSha: expect.stringMatching(/^[0-9a-f]{40}$/), dirty: false });
    for (const query of ['rev-parse HEAD --abbrev-ref HEAD', 'remote get-url origin']) {
      git.loseNext(1, query);
      expect({ query, facts: await gitFacts(checkout) }).toEqual({ query, facts });
      expect(git.armsLeft()).toBe(0);
    }
  });
});
