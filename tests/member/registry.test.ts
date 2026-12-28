/**
 * Registry and member store: 0700 dirs, 0600 files, atomic writes under the
 * registry lock, fail-closed reads (a 0644 entry is skipped by name, malformed
 * JSON is skipped), lookup by the worktree-aware root.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { listRegistryEntries, projectsDir, readRegistryEntry, registryEntryPath, registryKeyFor, writeRegistryEntry, REGISTRY_VERSION, type RegistryEntry } from '@myco/member/registry.js';
import { ensureMemberDir, memberRoot } from '@myco/member/store.js';
import { tempMycoHome } from './helpers/server.js';

let mycoHome: string;
const savedHome = process.env.MYCO_HOME;
const stderrLines: string[] = [];
const origErr = process.stderr.write.bind(process.stderr);

beforeEach(() => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  stderrLines.length = 0;
  (process.stderr as unknown as { write: (c: unknown) => boolean }).write = ((c: unknown) => { stderrLines.push(String(c)); return true; }) as never;
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
  (process.stderr as unknown as { write: unknown }).write = origErr;
});

const mode = (p: string) => fs.statSync(p).mode & 0o777;
const entryFor = (root: string, over: Partial<RegistryEntry> = {}): RegistryEntry => ({
  version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: 'https://s.example', token: 'tok', tokenId: 'mt_1', root, machineId: 'm1', joinedAt: 1, updatedAt: 1, ...over,
});

describe('member registry', () => {
  it('writes 0700 directories and a 0600 entry, atomically, keyed by the root hash', () => {
    const root = path.join(mycoHome, 'repo');
    writeRegistryEntry(entryFor(root), { mycoHome });
    expect(mode(memberRoot(mycoHome))).toBe(0o700);
    expect(mode(projectsDir(mycoHome))).toBe(0o700);
    const file = registryEntryPath(root, mycoHome);
    expect(path.basename(file)).toBe(`${registryKeyFor(root)}.json`);
    expect(mode(file)).toBe(0o600);
    expect(mode(path.join(projectsDir(mycoHome), '.lock'))).toBe(0o600);
    expect(fs.readdirSync(projectsDir(mycoHome)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(readRegistryEntry(root, mycoHome)).toEqual(entryFor(root));
  });

  it('reads fail closed: a 0644 entry is skipped by name, malformed JSON is skipped, a foreign root is skipped', () => {
    const root = path.join(mycoHome, 'repo');
    writeRegistryEntry(entryFor(root), { mycoHome });
    const other = path.join(mycoHome, 'other');
    writeRegistryEntry(entryFor(other), { mycoHome });
    fs.chmodSync(registryEntryPath(root, mycoHome), 0o644);
    expect(readRegistryEntry(root, mycoHome)).toBeNull();
    expect(stderrLines.join('')).toContain('registry entry skipped (loose-mode: 644)');
    fs.chmodSync(registryEntryPath(root, mycoHome), 0o600);
    fs.writeFileSync(registryEntryPath(root, mycoHome), '{not json', { mode: 0o600 });
    expect(readRegistryEntry(root, mycoHome)).toBeNull();
    expect(stderrLines.join('')).toContain('malformed');
    fs.copyFileSync(registryEntryPath(other, mycoHome), registryEntryPath(root, mycoHome));
    expect(readRegistryEntry(root, mycoHome)).toBeNull();
    expect(stderrLines.join('')).toContain('root mismatch');
    expect(listRegistryEntries(mycoHome).map((e) => e.root)).toEqual([other]);
  });

  for (const exists of [true, false]) {
    it(`refuses a registry lock symlink to an ${exists ? 'existing' : 'absent'} external target`, () => {
      const external = path.join(mycoHome, 'outside');
      if (exists) fs.writeFileSync(external, 'preserve', { mode: 0o644 });
      ensureMemberDir(projectsDir(mycoHome), mycoHome);
      fs.symlinkSync(external, path.join(projectsDir(mycoHome), '.lock'));
      expect(() => writeRegistryEntry(entryFor(path.join(mycoHome, 'repo')), { mycoHome })).toThrow();
      if (exists) {
        expect(fs.readFileSync(external, 'utf8')).toBe('preserve');
        expect(mode(external)).toBe(0o644);
      } else expect(fs.existsSync(external)).toBe(false);
    });
  }

  it('ensureMemberDir refuses a path outside the member root, by name or through a link, and fixes a loose mode', () => {
    expect(() => ensureMemberDir(path.join(mycoHome, 'elsewhere'), mycoHome)).toThrow('outside the member root');
    const outside = path.join(mycoHome, 'outside');
    fs.mkdirSync(outside, { mode: 0o755 });
    ensureMemberDir(memberRoot(mycoHome), mycoHome);
    fs.symlinkSync(outside, path.join(memberRoot(mycoHome), 'spool'));
    expect(() => ensureMemberDir(path.join(memberRoot(mycoHome), 'spool', 'proj_1'), mycoHome)).toThrow('out of');
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(mode(outside)).toBe(0o755);
    const dir = path.join(memberRoot(mycoHome), 'x', 'y');
    ensureMemberDir(dir, mycoHome);
    fs.chmodSync(dir, 0o755);
    ensureMemberDir(dir, mycoHome);
    expect(mode(dir)).toBe(0o700);
    expect(mode(path.join(memberRoot(mycoHome), 'x'))).toBe(0o700);
  });
});
