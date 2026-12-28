import { describe, expect, it } from 'bun:test';
import fencedFs, { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from '../support/fenced-fs.mjs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { runGrant } from '@myco/runner/drivers/grant.js';
import { runFilesystem } from '@myco/runner/drivers/codex.js';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';
import { claudeCodeDriver } from '@myco/runner/drivers/claude-code.js';
import { stubClaudeSource } from '../helpers/stub-claude-source.js';

const { renameSync } = fencedFs;

function fixture() {
  const parent = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-source-bound-')));
  const scratchDir = join(parent, 'run');
  const repo = join(scratchDir, 'repo');
  const home = join(parent, 'home');
  mkdirSync(repo, { recursive: true });
  mkdirSync(home);
  const mcpConfigPath = join(scratchDir, 'mcp.json');
  const outside = join(parent, 'other-project.txt');
  writeFileSync(mcpConfigPath, 'synthetic connection');
  writeFileSync(join(scratchDir, 'CLAUDE.md'), 'Standing source run instructions');
  writeFileSync(outside, 'synthetic private file');
  writeFileSync(join(home, 'auth.json'), 'synthetic login');
  writeFileSync(join(repo, 'README.md'), 'source');
  mkdirSync(join(repo, 'safe'));
  writeFileSync(join(repo, 'safe', 'a.ts'), 'source');
  mkdirSync(join(parent, 'other', 'dir'), { recursive: true });
  writeFileSync(join(parent, 'other', 'secret'), 'outside');
  writeFileSync(join(repo, 'secret'), 'source');
  symlinkSync(join(parent, 'other', 'dir'), join(repo, 'link'));
  symlinkSync(outside, join(repo, 'escape'));
  symlinkSync(home, join(repo, 'escape-dir'));
  return { scratchDir, mcpConfigPath, repo, home, outside, prompt: 'inspect', credentialEnv: {}, sourceReadOnly: true };
}

describe('source file permission boundary (#1636)', () => {
  it('refuses source roots and declared instructions that alias host files', () => {
    const spec = fixture();
    renameSync(spec.repo, join(spec.scratchDir, 'saved-repo'));
    symlinkSync(spec.home, spec.repo);
    expect(() => runGrant(spec, { sourceGit: 'none', asking: { kind: 'native' } })).toThrow('Source checkout');
    const instructions = fixture();
    renameSync(join(instructions.scratchDir, 'CLAUDE.md'), join(instructions.scratchDir, 'saved-instructions'));
    symlinkSync(instructions.outside, join(instructions.scratchDir, 'CLAUDE.md'));
    expect(() => runGrant(instructions, { sourceGit: 'none', asking: { kind: 'native' } })).toThrow('Run input');
  });
  it('executes Claude\'s blocking SDK permission callback through the native driver before attempted reads', async () => {
    const spec = fixture();
    const inputs = [
      { tool_name: 'Read', tool_input: { file_path: join(spec.repo, 'README.md') } },
      { tool_name: 'Grep', tool_input: { path: join(spec.repo, 'safe'), pattern: 'source' } },
      { tool_name: 'Glob', tool_input: { path: join(spec.repo, 'safe'), pattern: '*.ts' } },
      ...[spec.outside, spec.mcpConfigPath, 'repo/../../other-project.txt', 'repo/link/../secret', join(spec.repo, 'escape'), join(spec.repo, 'escape-dir', 'auth.json')].map((file_path) => ({ tool_name: 'Read', tool_input: { file_path } })),
      ...[spec.home, spec.scratchDir].map((path) => ({ tool_name: 'Grep', tool_input: { path, pattern: 'source' } })),
      { tool_name: 'Read', tool_input: {} },
      { tool_name: 'Glob', tool_input: { path: join(spec.repo, 'safe'), pattern: `${spec.home}/**` } },
      { tool_name: 'Glob', tool_input: { path: join(spec.repo, 'safe'), pattern: '../**' } },
      { tool_name: 'Glob', tool_input: { path: join(spec.repo, 'safe'), pattern: '{../../mcp.json,*.ts}' } },
      { tool_name: 'Grep', tool_input: { path: join(spec.repo, 'safe'), pattern: 'source', glob: '../**' } },
      { tool_name: 'Bash', tool_input: { command: `cat ${spec.outside}` } },
    ];
    const bin = stubClaudeSource(['{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'], inputs);
    const oldPath = process.env.PATH;
    try {
      process.env.PATH = `${bin}:${oldPath}`;
      for await (const _event of claudeCodeDriver.run(spec, new AbortController().signal)) { /* consume native stream */ }
    } finally { process.env.PATH = oldPath; }
    const decisions = JSON.parse(readFileSync(join(bin, 'decisions.json'), 'utf8'));
    const args = readFileSync(join(bin, 'argv.txt'), 'utf8').split('\n');
    expect(decisions).toEqual(['allow', 'allow', 'allow', ...inputs.slice(3).map(() => 'deny')]);
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args).not.toContain('Read');
    const initialized = JSON.parse(readFileSync(join(bin, 'initialize.json'), 'utf8'));
    expect(initialized.appendSystemPrompt).toBe('Standing source run instructions');
  });
  it('Codex denies undeclared run files and resolves symlink targets under its filesystem profile', () => {
    const spec = fixture();
    const filesystem = runFilesystem(spec, spec.home, null, null);
    const access = (path: string) => Object.entries(filesystem).filter(([root]) => !root.startsWith(':') && (path === root || path.startsWith(root + '/'))).sort(([a], [b]) => b.length - a.length)[0]?.[1] ?? 'deny';
    expect(access(realpathSync(join(spec.repo, 'README.md')))).toBe('read');
    for (const path of [spec.mcpConfigPath, spec.outside, join(spec.home, 'auth.json'), resolve(spec.scratchDir, 'undeclared.txt')]) {
      expect(access(path.endsWith('undeclared.txt') ? path : realpathSync(path))).toBe('deny');
    }
  });
});
