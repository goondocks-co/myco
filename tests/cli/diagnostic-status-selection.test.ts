/**
 * `member status` reads the registry the way a report does.
 *
 * Status and export answer the same question about the same files, so both take
 * the same strict selection: a damaged entry is named as one nothing could read,
 * never as a root that never joined. The commands that act keep `entriesFor`,
 * which reads through the runtime path and may migrate. Nothing here writes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runStatus } from '@myco/cli/member.js';
import { registryEntryPath, writeRegistryEntry, type RegistryEntry } from '@myco/member/registry.js';
import { missingMembershipPath, recordMissingMembership } from '@myco/member/no-membership.js';
import { tempMycoHome } from '../member/helpers/server.js';

const NOW = 1_800_000_000_000;

let mycoHome: string;
const savedHome = process.env.MYCO_HOME;
const temps: string[] = [];
beforeEach(() => { mycoHome = tempMycoHome(); process.env.MYCO_HOME = mycoHome; });
afterEach(() => {
  if (savedHome === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = savedHome;
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempProjectRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-status-')));
  execFileSync('git', ['init', '-q'], { cwd: root });
  temps.push(root);
  return root;
}

const entry = (root: string): RegistryEntry => ({
  version: 2, projectId: 'proj_1', serverUrl: 'https://deployment.example', token: 'mt_thisisaverysecrettokenvalue',
  tokenId: 'mt_abc123', memberId: 'mem_dev', machineId: 'dev-laptop', root, joinedAt: NOW, updatedAt: NOW,
});

/** Runs status over `cwd` and returns what each stream received. */
function status(args: readonly string[], cwd: string): { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  runStatus(args, { mycoHome, cwd, now: () => NOW, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
  return { out, err };
}

/** An entry file that is there and holds nothing a read can use. */
const damage = (root: string) => fs.writeFileSync(registryEntryPath(root, mycoHome), '{"nope":1}', { mode: 0o600 });

describe('a registry entry status could not read', () => {

  it('counts what it could not read with --all, and still prints the memberships it could', () => {
    const good = tempProjectRoot();
    const bad = tempProjectRoot();
    writeRegistryEntry(entry(good), { mycoHome });
    writeRegistryEntry({ ...entry(bad), projectId: 'proj_2' }, { mycoHome });
    damage(bad);

    const { out } = status(['--all'], good);
    expect(out.join('\n')).toContain('registry:   1 entry could not be read');
    expect(out.filter((l) => l.startsWith('project:'))).toHaveLength(1);
  });
});

describe('a missed-capture record status could not use', () => {
  /** A record file for `at`, holding whatever is given. */
  function writeRecordAt(at: string, value: unknown): void {
    recordMissingMembership(at, { mycoHome, now: () => NOW, invokedBy: 'hook stop' });
    fs.writeFileSync(missingMembershipPath(at, mycoHome), JSON.stringify(value), { mode: 0o600 });
  }

  it('never names another project, reporting a record keyed to one root and naming another', () => {
    const mine = tempProjectRoot();
    writeRegistryEntry(entry(mine), { mycoHome });
    writeRecordAt(mine, { version: 1, root: '/home/dev/theirs', count: 4, firstAt: NOW, lastAt: NOW });

    const { out } = status([], mine);
    expect(out.join('\n')).toContain('unmembered: unknown');
    expect(out.join('\n')).not.toContain('/home/dev/theirs');
  });
});
