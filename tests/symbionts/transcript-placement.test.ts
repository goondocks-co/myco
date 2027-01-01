/**
 * Placing a transcript under the project it belongs to when the directory it
 * records is not inside a connected checkout: a worktree beside the checkout
 * (live capture resolves those to the main checkout, so an import must too), a
 * worktree since removed, a root spelled in another case.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transcriptPlacer, type PlacementGit } from '@myco/symbionts/transcript-attribution.js';
import { collectCandidates } from '@myco/member/import.js';
import { resolveMemberProjectRoot } from '@myco/member/credential.js';

const line = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;

function claudeTranscript(dir: string, cwd: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${crypto.randomUUID()}.jsonl`);
  fs.writeFileSync(file, line({ type: 'user', cwd, message: { content: 'hi' } }));
  return file;
}

function codexTranscript(dir: string, cwd: string, meta: Record<string, unknown> = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-09-01T10-00-00-${crypto.randomUUID()}.jsonl`);
  fs.writeFileSync(file, line({ type: 'session_meta', payload: { cwd, source: 'cli', ...meta } }));
  return file;
}

const noGit: PlacementGit = { mainCheckout: () => null };

describe('placing a transcript', () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-place-')));
  const root = path.join(base, 'Repos', 'myco');
  const worktree = path.join(base, 'Repos', 'myco-lane-x');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  const store = path.join(base, 'store');

  it('never maps a nested repository or an unresolved target onto an ancestor Project', () => {
    const personal = path.join(root, 'homelab');
    const gone = path.join(base, 'removed');
    for (const git of [noGit, { mainCheckout: (dir: string) => dir === personal ? personal : null }]) {
      const place = transcriptPlacer([root], { git, repositoryRoots: [root, personal], mappings: [{ from: gone, to: personal }] });
      expect(place('claude-code', claudeTranscript(store, gone))).toMatchObject({ kind: 'elsewhere', directory: gone });
    }
  });

  it('live capture and import resolve a real worktree to the same main checkout', () => {
    const repo = path.join(base, 'real-repo');
    const tree = path.join(base, 'real-repo-wt');
    fs.mkdirSync(repo, { recursive: true });
    const git = (args: string, cwd: string) => Bun.spawnSync(['git', ...args.split(' ')], { cwd, stdout: 'ignore', stderr: 'ignore' }).exitCode;
    expect(git('init -q -b main', repo)).toBe(0);
    expect(git('-c user.email=t@t -c user.name=t commit -q --allow-empty -m init', repo)).toBe(0);
    expect(git(`worktree add -q ${tree}`, repo)).toBe(0);
    fs.mkdirSync(path.join(tree, 'packages'), { recursive: true });
    const place = transcriptPlacer([repo]);
    expect(place('claude-code', claudeTranscript(store, tree))).toEqual({ kind: 'bound', root: repo });
    expect(place('claude-code', claudeTranscript(store, path.join(tree, 'packages')))).toEqual({ kind: 'bound', root: repo });
    expect(resolveMemberProjectRoot(path.join(tree, 'packages'))).toBe(repo);
    fs.appendFileSync(path.join(repo, '.git', 'config'), '\n[include]\n path = extra-config\n[extensions]\n worktreeConfig = true\n');
    fs.writeFileSync(path.join(repo, '.git', 'worktrees', 'real-repo-wt', 'config.worktree'), '[core]\n autocrlf = false\n');
    expect(resolveMemberProjectRoot(path.join(tree, 'packages'))).toBe(repo);
    expect(transcriptPlacer([repo])('claude-code', claudeTranscript(store, tree))).toEqual({ kind: 'bound', root: repo });
    fs.rmSync(tree, { recursive: true });
    expect(transcriptPlacer([repo])('claude-code', claudeTranscript(store, path.join(tree, 'packages')))).toEqual({ kind: 'bound', root: repo });
    fs.mkdirSync(tree);
    expect(git('init -q', tree)).toBe(0);
    expect(transcriptPlacer([repo])('claude-code', claudeTranscript(store, path.join(tree, 'gone')))).toMatchObject({ kind: 'elsewhere', directory: path.join(tree, 'gone') });
    fs.rmSync(tree, { recursive: true });
    expect(git('worktree prune', repo)).toBe(0);
    expect(transcriptPlacer([repo])('claude-code', claudeTranscript(store, tree))).toMatchObject({ kind: 'elsewhere', directory: tree });
  });

  it('excludes agent scratch directories even when a mapping or recorded remote would bind them', () => {
    const cwd = path.join(os.tmpdir(), 'claude-501', 'project', 'scratchpad', 'repo');
    const place = transcriptPlacer([root], { mappings: [{ from: os.tmpdir(), to: root }] });
    expect(place('codex', codexTranscript(store, cwd, { git: { repository_url: 'https://github.com/goondocks-co/myco.git' } }))).toEqual({ kind: 'excluded' });
    const held = process.env.MYCO_TEMPORARY_FOLDERS;
    process.env.MYCO_TEMPORARY_FOLDERS = path.join(os.tmpdir(), 'claude-501');
    try {
      expect(place('claude-code', claudeTranscript(store, cwd))).toEqual({ kind: 'excluded' });
    } finally {
      if (held === undefined) delete process.env.MYCO_TEMPORARY_FOLDERS; else process.env.MYCO_TEMPORARY_FOLDERS = held;
    }
  });
});

describe('what the transcript import leaves out', () => {
  it('takes a run without a terminal, and leaves out a sub-agent\'s thread as live capture does', () => {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-drop-')));
    const root = path.join(base, 'repo');
    fs.mkdirSync(root, { recursive: true });
    const held = process.env.HOME;
    process.env.HOME = base;
    try {
      const day = path.join(base, '.codex', 'sessions', '2026', '09', '01');
      const files = [
        codexTranscript(day, root),
        codexTranscript(day, root, { source: { subagent: { thread_spawn: { parent_thread_id: 'p' } } } }),
        codexTranscript(day, root, { source: 'exec' }),
      ];
      const old = new Date(Date.now() - 60 * 60_000);
      for (const f of files) fs.utimesSync(f, old, old);
      const collected = collectCandidates(['codex'], [root], 'machine_1', path.join(base, 'myco-home'), Date.now());
      expect(collected.dropped).toBe(1);
      expect(collected.candidates.map((c) => c.filePath).sort()).toEqual([files[0], files[2]].sort());
    } finally {
      if (held === undefined) delete process.env.HOME; else process.env.HOME = held;
    }
  });
});
