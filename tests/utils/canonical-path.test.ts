import { expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalRootIdentity, type CanonicalRootIdentityDeps } from '@myco/utils/git-files.js';

const fakeFs = (deps: CanonicalRootIdentityDeps): CanonicalRootIdentityDeps => ({ ...deps, lstat: deps.lstat ?? deps.stat });

it('native realpath expands Windows 8.3 aliases and drive case before a case-insensitive identity probe', () => {
  const calls: string[] = [];
  const deps = {
    paths: path.win32 as typeof path,
    realpath: (p: string) => { calls.push(p); return 'C:\\Runner Long Name\\Repo'; },
    stat: () => ({ dev: 7, ino: 42 }),
    caseCache: new Map(),
  };
  expect(canonicalRootIdentity('c:\\RUNNER~1\\Repo', fakeFs(deps))).toBe('c:\\runner long name\\repo');
  expect(canonicalRootIdentity('C:\\Runner Long Name\\Repo', fakeFs(deps))).toBe('c:\\runner long name\\repo');
  expect(calls).toEqual(['c:\\RUNNER~1\\Repo', 'C:\\Runner Long Name\\Repo']);
});

it('a case-flipped symlink sibling cannot merge repositories on a sensitive filesystem (injected filesystem)', () => {
  const deps = {
    paths: path.posix as typeof path, realpath: (p: string) => p, caseCache: new Map(),
    stat: (p: string) => ({ dev: 1, ino: p.startsWith('/Work') ? 10 : 20 }),
    lstat: (p: string) => ({ dev: 1, ino: p.endsWith('/Proj') ? 30 : p.startsWith('/Work') ? 10 : 20 }),
  };
  expect(canonicalRootIdentity('/Work/proj', fakeFs(deps))).toBe('/Work/proj');
  expect(canonicalRootIdentity('/work/proj', fakeFs(deps))).toBe('/work/proj');
});

const caseVolume = process.env.MYCO_TEST_CASE_VOLUME;
it.skipIf(!caseVolume)('case-flipped symlink siblings stay distinct on a case-sensitive image (host must provide a mounted test volume)', () => {
  const base = fs.mkdtempSync(path.join(caseVolume!, 'case-probe-'));
  try {
    for (const name of ['Work', 'work']) {
      fs.mkdirSync(path.join(base, name, 'proj'), { recursive: true });
      fs.symlinkSync('proj', path.join(base, name, 'Proj'), 'dir');
    }
    const upper = path.join(base, 'Work', 'proj');
    const lower = path.join(base, 'work', 'proj');
    expect(fs.statSync(upper, { bigint: true }).ino).not.toBe(fs.statSync(lower, { bigint: true }).ino);
    expect(canonicalRootIdentity(upper)).not.toBe(canonicalRootIdentity(lower));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
