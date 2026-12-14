import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import worker from '@myco-server-worker/index.js';
import { COMMANDS } from '@myco/cli/command-registry.js';
import { scanForContamination } from '@myco/skills/contamination.js';
import {
  SHIPPED_SKILLS_DIR,
  SHIPPED_SKILL_LISTING_MAX_BYTES,
  SHIPPED_SKILL_LISTING_TOTAL_MAX_BYTES,
  SHIPPED_SKILL_MAX_LINES,
} from '@myco/skills/names.js';
import { WHITESPACE_PATH_REFUSAL } from '@myco/symbionts/installer.js';
import { envelope, memberPost, publishFixture, sqliteEnv } from '../myco-server/helpers/fixtures.js';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CATALOGUE_MAX_BYTES = 32_768;
const MAX_PROJECT_DESCRIPTION_CHARS = 1024;
const WINDOWS_ARCHITECTURE_REFUSAL = "Could not determine this machine's processor architecture; nothing was installed.";
const SKILLS_ROOT = path.join(REPO_ROOT, 'packages/myco', SHIPPED_SKILLS_DIR);
const PLUGIN_SKILLS_ROOT = path.join(REPO_ROOT, 'plugins/myco', SHIPPED_SKILLS_DIR);
const PROJECT_SKILLS_ROOT = path.join(REPO_ROOT, '.agents/skills');
/** Claude Code skill frontmatter fields that load without an approval prompt or headless refusal. */
const ALLOWED_HEADER_FIELDS = new Set(['name', 'description', 'when_to_use', 'user-invocable', 'argument-hint']);
const LOAD_TIME_COMMAND = /(?:^[ \t]*(?:`{3,}|~{3,})!|^[ \t]*!(?:`{3,}|~{3,})|!\`[^`\r\n]+\`)/m;

const skillNamesIn = (root: string): string[] =>
  fs.readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'SKILL.md')))
    .map((d) => d.name)
    .sort();

function parseSkill(markdown: string): { fields: Record<string, unknown>; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(markdown);
  if (!match) return null;
  const parsed: unknown = parse(match[1]);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return { fields: parsed as Record<string, unknown>, body: match[2] ?? '' };
}

function headerViolations(skill: string, dirName: string, markdown: string): string[] {
  const parsed = parseSkill(markdown);
  if (!parsed) return [`${skill}: missing YAML frontmatter`];
  const { fields, body } = parsed;
  const issues: string[] = [];
  for (const field of Object.keys(fields)) {
    if (!ALLOWED_HEADER_FIELDS.has(field)) issues.push(`${skill}: disallowed header field "${field}"`);
  }
  if (fields.name !== dirName) issues.push(`${skill}: header field "name" must match "${dirName}"`);
  if (typeof fields.description !== 'string' || fields.description.trim().length === 0) {
    issues.push(`${skill}: header field "description" must be a non-empty string`);
  }
  if ('when_to_use' in fields && (typeof fields.when_to_use !== 'string' || fields.when_to_use.trim().length === 0)) {
    issues.push(`${skill}: header field "when_to_use" must be a non-empty string`);
  }
  if ('user-invocable' in fields && typeof fields['user-invocable'] !== 'boolean') {
    issues.push(`${skill}: header field "user-invocable" must be a boolean`);
  }
  if ('argument-hint' in fields && (typeof fields['argument-hint'] !== 'string' || fields['argument-hint'].trim().length === 0)) {
    issues.push(`${skill}: header field "argument-hint" must be a non-empty string`);
  }
  const command = LOAD_TIME_COMMAND.exec(body);
  if (command) issues.push(`${skill}: body runs a command at load (${command[0].trim()})`);
  return issues;
}

const bytes = (s: string): number => new TextEncoder().encode(s).length;
const read = (name: string, root = SKILLS_ROOT): string => fs.readFileSync(path.join(root, name, 'SKILL.md'), 'utf-8');
const NAMES = skillNamesIn(SKILLS_ROOT);
const PROJECT_NAMES = skillNamesIn(PROJECT_SKILLS_ROOT);

it('holds packaged and project skill headers to load-safe fields and refuses load-time commands', () => {
  expect(NAMES).toEqual(['myco', 'myco-handoff', 'myco-okf', 'myco-rules', 'myco-setup']);
  expect(skillNamesIn(PLUGIN_SKILLS_ROOT)).toEqual(NAMES);
  expect(PROJECT_NAMES.length).toBeGreaterThan(0);
  const violations = [
    ...NAMES.flatMap((name) => headerViolations(`packages/myco/skills/${name}`, name, read(name, SKILLS_ROOT))),
    ...NAMES.flatMap((name) => headerViolations(`plugins/myco/skills/${name}`, name, read(name, PLUGIN_SKILLS_ROOT))),
    ...PROJECT_NAMES.flatMap((name) => {
      const md = read(name, PROJECT_SKILLS_ROOT);
      const desc = String(parseSkill(md)?.fields.description ?? '');
      const extra = desc.length > MAX_PROJECT_DESCRIPTION_CHARS ? [`.agents/skills/${name}: description exceeds ${MAX_PROJECT_DESCRIPTION_CHARS} characters`] : [];
      return [...headerViolations(`.agents/skills/${name}`, name, md), ...extra];
    }),
  ];
  expect(violations).toEqual([]);
  expect(headerViolations('packages/myco/skills/myco-setup', 'myco-setup', '---\nname: myco-setup\ndescription: Setup\nallowed-tools: Read, Bash\n---\n# Setup\n')).toEqual([
    'packages/myco/skills/myco-setup: disallowed header field "allowed-tools"',
  ]);
  expect(headerViolations('.agents/skills/debug-capture', 'debug-capture', '---\nname: debug-capture\ndescription: Debug\nallowed-tools: Read\n---\n# Debug\n')).toEqual([
    '.agents/skills/debug-capture: disallowed header field "allowed-tools"',
  ]);
  expect(headerViolations('packages/myco/skills/myco', 'myco', '---\nname: myco\ndescription: Memory\n---\n!`git status`\n')).toEqual([
    'packages/myco/skills/myco: body runs a command at load (!`git status`)',
  ]);
});

describe('the skills that ship with Myco', () => {
  for (const name of NAMES) {
    describe(name, () => {
      const markdown = read(name);
      const fields = parseSkill(markdown)?.fields ?? {};

      it('declares when_to_use and fits the per-skill listing budget, line cap and own-file bounds', () => {
        expect(typeof fields.when_to_use).toBe('string');
        const listing = bytes(String(fields.description ?? '')) + bytes(String(fields.when_to_use ?? ''));
        expect(listing).toBeGreaterThan(0);
        expect(listing).toBeLessThanOrEqual(SHIPPED_SKILL_LISTING_MAX_BYTES);
        expect(markdown.split('\n').length).toBeLessThanOrEqual(SHIPPED_SKILL_MAX_LINES);
        const dir = path.join(SKILLS_ROOT, name);
        const referenced = [...markdown.matchAll(/`((?:references|scripts)\/[A-Za-z0-9._/-]+)`/g)].map((m) => m[1]);
        expect(referenced.filter((rel) => !fs.existsSync(path.join(dir, rel)))).toEqual([]);
        expect(scanForContamination(markdown).hard.map((s) => s.kind)).toEqual([]);
      });
    });
  }

  it('fits the listing budget for every entry added together', () => {
    const total = NAMES.reduce((sum, name) => {
      const fields = parseSkill(read(name))?.fields ?? {};
      return sum + bytes(String(fields.description ?? '')) + bytes(String(fields.when_to_use ?? ''));
    }, 0);
    expect(total).toBeLessThanOrEqual(SHIPPED_SKILL_LISTING_TOTAL_MAX_BYTES);
  });
});

describe('the catalogue the Deployment carries', () => {
  const CATALOGUE = path.join(REPO_ROOT, 'packages/myco-shared/src/skills.generated.ts');

  it('carries listing text and no skill body, within the size tripwire', () => {
    const catalogue = fs.readFileSync(CATALOGUE, 'utf-8');
    expect(catalogue).toContain('SHIPPED_SKILLS');
    for (const name of NAMES) {
      const heading = /^# (.+)$/m.exec(read(name))?.[1];
      expect({ name, heading: heading !== undefined }).toEqual({ name, heading: true });
      expect({ name, bodyLeaked: catalogue.includes(`# ${heading}`) }).toEqual({ name, bodyLeaked: false });
    }
    expect(catalogue).not.toContain('"content"');
    expect(fs.statSync(CATALOGUE).size).toBeLessThan(CATALOGUE_MAX_BYTES);
  });
});

describe('the setup skill against the code it drives', () => {
  const markdown = read('myco-setup');

  it('leads owners, members, 1.4 moves and runners through guided setup', () => {
    for (const expected of [
      'Setup handles new owners, joining, running work and moving 1.4 history.',
      'myco setup --join <address>',
      'myco setup --create cloudflare',
      'myco setup --create local',
      'myco setup --cutover\n```\n\nSetup guides the move, previews changes and resumes after interruption.',
      'For the manual path, sign in to the chosen Deployment and preview:',
      'myco cutover --dry-run',
      'Use `--no-cutover` to leave the move pending.',
      'Repeat `--route <projectId>=<url>`',
      '`--skip <projectId>`',
      'on the manual cutover command, `--map <old-dir>=<repo-root>`',
      "On an always-on machine, run `myco setup` and choose **Run Myco's work**.",
      'myco setup --runner <address>',
    ]) expect(markdown).toContain(expected);
  });

  it('names only commands the CLI registers', () => {
    const registered = new Set(Object.keys(COMMANDS));
    expect(registered.size).toBeGreaterThan(0);
    const fenced = [...markdown.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].map((m) => m[1]).join('\n');
    const named = [
      ...[...fenced.matchAll(/^myco ([a-z][a-z-]*)/gm)].map((m) => m[1]),
      ...[...markdown.matchAll(/`myco ([a-z][a-z-]*)`/g)].map((m) => m[1]),
    ];
    expect(named.length).toBeGreaterThan(0);
    expect([...new Set(named)].filter((verb) => !registered.has(verb))).toEqual([]);
  });

  it('names refusals that still exist at their source', () => {
    const ps1 = fs.readFileSync(path.join(REPO_ROOT, 'docs/install.ps1'), 'utf-8');
    expect(ps1).toContain(WINDOWS_ARCHITECTURE_REFUSAL);
    const whitespaceAdvice = WHITESPACE_PATH_REFUSAL.slice(WHITESPACE_PATH_REFUSAL.indexOf('Move Myco'));
    expect(whitespaceAdvice.length).toBeGreaterThan(20);
    expect(markdown).toContain('path with no spaces');
    expect(markdown).toContain('whitespace');
    expect(markdown).toContain("could not determine this machine's processor architecture");
  });
});

it('admits the shipped tool examples with their placeholders bound to live records', async () => {
  const f = sqliteEnv();
  try {
    const credential = await issueMemberToken(f.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await worker.fetch(memberPost(credential.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, '/mcp'), f.env);
      const body = await response.json() as any;
      expect(body.error, JSON.stringify({ name, args, body })).toBeUndefined();
      const result = body.result?.structuredContent?.result;
      expect(result?.ok, JSON.stringify({ name, args, result })).not.toBe(false);
      return result;
    };
    const captured = await worker.fetch(memberPost(credential.token, envelope()), f.env);
    expect(captured.status).toBe(200);
    await publishFixture(f);
    const base = { project: 'proj_1', session_id: 'sess_1' };
    const seed = () => call('myco_spores', { ...base, op: 'save', type: 'gotcha', content: 'Fixture knowledge.', agent_line: 'When using this fixture, retain its evidence.' });
    const plan = await call('myco_plans', { ...base, op: 'save', plan_key: 'example', content: '# Example' });
    let examples = 0;
    for (const relative of fs.readdirSync(SKILLS_ROOT, { recursive: true }).map(String).filter((file) => file.endsWith('.md'))) {
      const markdown = fs.readFileSync(path.join(SKILLS_ROOT, relative), 'utf8');
      const calls: { name: string; json: string }[] = [];
      const consumed: { start: number; end: number }[] = [];
      for (const m of markdown.matchAll(/(myco_[a-z_]+)\s*(?:\(\s*)?(?=\{)/g)) {
        const start = m.index! + m[0].length;
        let json: string | undefined;
        for (let end = markdown.indexOf('}', start); end !== -1; end = markdown.indexOf('}', end + 1)) {
          try { JSON.parse(markdown.slice(start, end + 1)); json = markdown.slice(start, end + 1); break; } catch { /* The JSON object may continue. */ }
        }
        expect(json, `${relative}: ${m[1]} example must be JSON`).toBeDefined();
        calls.push({ name: m[1], json: json! });
        const closing = /^\s*\)/.exec(markdown.slice(start + json!.length))?.[0].length ?? 0;
        consumed.push({ start: m.index!, end: start + json!.length + closing });
      }
      for (const m of markdown.matchAll(/myco tool call (myco_[a-z_]+)[^\n]*--input '([^']+)'/g)) {
        expect(m[0]).toContain('--credential registry');
        calls.push({ name: m[1], json: m[2] });
      }
      for (const m of markdown.matchAll(/<<'EOF'\n([\s\S]*?)\nEOF\n(myco tool call (myco_[a-z_]+)[^\n]+)/g)) {
        expect(m[2]).toContain('--credential registry');
        calls.push({ name: m[3], json: m[1] });
      }
      for (const fence of markdown.matchAll(/^[ \t]*(`{3,}|~{3,})json[ \t]*\r?\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm)) {
        const start = fence.index! + fence[0].indexOf('\n') + 1;
        let remaining = fence[2];
        const ranges = consumed.filter((range) => range.start >= start && range.end <= start + fence[2].length);
        expect(ranges.length, `${relative}: fenced json must contain a consumed tool example`).toBeGreaterThan(0);
        for (const range of ranges.reverse()) {
          remaining = remaining.slice(0, range.start - start) + remaining.slice(range.end - start);
        }
        expect(remaining.trim(), `${relative}: fenced json must be consumed as a tool example`).toBe('');
      }
      for (const example of calls) {
        const old = await seed(), next = await seed();
        const args = JSON.parse(example.json, (key, value) => {
          if (typeof value !== 'string' || !value.includes('<')) return value;
          if (key === 'project') return base.project;
          if (key === 'session_id' || key === 'session') return base.session_id;
          if (key === 'id') return example.name === 'myco_plans' ? plan.id : example.name === 'myco_sessions' ? base.session_id : old.id;
          if (key === 'old_spore_id') return old.id;
          if (key === 'new_spore_id') return next.id;
          return value.replace(/<[^>]+>/g, 'example');
        });
        await call(example.name, args);
        examples++;
      }
    }
    expect(examples).toBeGreaterThan(0);
  } finally { f.sqlite.close(); }
});
