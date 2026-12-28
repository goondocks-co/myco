import { describe, expect, it } from 'bun:test';
import fs, { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { sourceAccess, sourceToolAllows } from '@myco/runner/drivers/source-access.js';
import { claudeCodeDriver } from '@myco/runner/drivers/claude-code.js';
import { stubClaudeSource } from '../helpers/stub-claude-source.js';
import { runFilesystem } from '@myco/runner/drivers/codex.js';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';

function fixture() {
  const scratchDir = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-source-correction-')));
  const repo = join(scratchDir, 'repo');
  mkdirSync(repo);
  writeFileSync(join(scratchDir, 'mcp.json'), '{"mcpServers":{}}');
  const outside = join(scratchDir, 'private.txt');
  writeFileSync(outside, 'FORBIDDEN_PRIVATE_CONTENT');
  writeFileSync(join(repo, 'source.txt'), 'ALLOWED_SOURCE_CONTENT');
  symlinkSync(outside, join(repo, 'escape'));
  symlinkSync(join(scratchDir, 'absent'), join(repo, 'dangling'));
  return { scratchDir, mcpConfigPath: join(scratchDir, 'mcp.json'), repo, outside, prompt: 'inspect', sourceReadOnly: true, credentialEnv: {} };
}

describe('source containment corrections', () => {
  it('allows checkout-wide and implicit searches while physically excluding outward and dangling links', () => {
    const spec = fixture();
    const policy = sourceAccess(spec.scratchDir);
    expect(sourceToolAllows(policy, 'Grep', { path: spec.repo, pattern: 'CONTENT' })).toBe(true);
    expect(sourceToolAllows(policy, 'Grep', { pattern: 'CONTENT' })).toBe(true);
    expect(sourceToolAllows(policy, 'Search', { pattern: 'CONTENT' })).toBe(true);
    expect(fs.existsSync(join(spec.repo, 'escape'))).toBe(false);
    expect(fs.lstatSync(join(spec.repo, 'source.txt')).isFile()).toBe(true);
    const output = execFileSync('find', [spec.repo, '-type', 'f'], { encoding: 'utf8' });
    expect(output).toContain('source.txt');
    expect(output).not.toContain('escape');
    expect(fs.readFileSync(spec.outside, 'utf8')).toBe('FORBIDDEN_PRIVATE_CONTENT');
  });
  for (const failure of ['timeout', 'throw'] as const) {
    it(`fails closed when the native hook ${failure}s, including in-cwd reads`, async () => {
      const spec = fixture();
      const mcpConfigPath = join(spec.scratchDir, 'mcp.json');
      writeFileSync(mcpConfigPath, '{"mcpServers":{}}');
      const bin = stubClaudeSource(['{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'], [
        { tool_name: 'Read', tool_input: { file_path: join(spec.repo, 'source.txt') } },
        { tool_name: 'Read', tool_input: { file_path: spec.outside } },
      ], failure);
      const previous = process.env.PATH;
      try {
        process.env.PATH = `${bin}:${previous}`;
        for await (const _event of claudeCodeDriver.run({ ...spec, mcpConfigPath }, new AbortController().signal)) { /* consume */ }
      } finally { process.env.PATH = previous; }
      expect(JSON.parse(fs.readFileSync(join(bin, 'decisions.json'), 'utf8'))).toEqual(['deny', 'deny']);
      expect(fs.readFileSync(join(bin, 'cwd.txt'), 'utf8')).toBe(fs.realpathSync(spec.repo));
      const args = fs.readFileSync(join(bin, 'argv.txt'), 'utf8').split('\n');
      expect(args).not.toContain('--permission-prompts');
    });
  }
  it('refuses installation directory grants that expose the operator home or protected homes', () => {
    const spec = fixture();
    const operator = join(spec.scratchDir, 'operator');
    const redirected = join(spec.scratchDir, 'redirected');
    mkdirSync(operator);
    mkdirSync(redirected);
    mkdirSync(join(operator, '.codex', 'bin'), { recursive: true });
    mkdirSync(join(operator, 'bin'));
    writeFileSync(join(operator, 'package.json'), '{"name":"@openai/codex"}');
    writeFileSync(join(operator, '.codex', 'package.json'), '{"name":"@openai/codex"}');
    const temporary = removeWhenTestsEnd(join(tmpdir(), `codex-install-${basename(spec.scratchDir)}`));
    writeFileSync(temporary, 'synthetic executable');
    expect(() => runFilesystem(spec, redirected, temporary, null)).toThrow('Install Codex somewhere narrower');
    const previous = process.env.HOME;
    const previousCodexHome = process.env.CODEX_HOME;
    try {
      process.env.HOME = operator;
      process.env.CODEX_HOME = join(operator, '.codex');
      for (const executable of [join(operator, 'codex'), join(operator, 'bin', 'codex'), join(operator, '.codex', 'bin', 'codex')]) {
        writeFileSync(executable, 'synthetic executable');
        expect(() => runFilesystem(spec, redirected, executable, null)).toThrow('Install Codex somewhere narrower');
      }
    } finally {
      process.env.HOME = previous;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
    }
  });
  it('preserves prompt text while preventing native file-mention expansion', async () => {
    const spec = fixture();
    const prompt = `Inspect @${spec.outside} and @source.txt; literal email bob@example.org`;
    const bin = stubClaudeSource(['{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}']);
    const previous = process.env.PATH;
    try {
      process.env.PATH = `${bin}:${previous}`;
      for await (const _event of claudeCodeDriver.run({ ...spec, prompt }, new AbortController().signal)) { /* consume */ }
    } finally { process.env.PATH = previous; }
    const sent = JSON.parse(fs.readFileSync(join(bin, 'prompt.json'), 'utf8'));
    const text = typeof sent === 'string' ? sent : sent.map((block: { text: string }) => block.text).join('');
    expect(text).not.toContain('@');
    expect(JSON.parse(text.slice(text.indexOf('\n') + 1))).toBe(prompt);
  });
  it('refuses an installation containing a protected Myco home before that home exists', () => {
    const spec = fixture();
    const home = join(spec.scratchDir, 'redirected');
    const install = join(spec.scratchDir, 'installation');
    mkdirSync(home);
    mkdirSync(install);
    const executable = join(install, 'codex');
    writeFileSync(executable, 'synthetic executable');
    const previous = process.env.MYCO_HOME;
    try {
      process.env.MYCO_HOME = join(install, 'future-myco-home');
      expect(() => runFilesystem(spec, home, executable, null)).toThrow("overlaps Myco's folder");
    } finally { process.env.MYCO_HOME = previous; }
  });
});
