import { expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { SHIPPED_SKILLS_DIR } from '@myco/skills/names.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SKILLS_ROOT = path.join(REPO_ROOT, 'packages/myco', SHIPPED_SKILLS_DIR);
const PLUGIN_SKILLS_ROOT = path.join(REPO_ROOT, 'plugins/myco', SHIPPED_SKILLS_DIR);
const PROJECT_SKILLS_ROOT = path.join(REPO_ROOT, '.agents/skills');
const ALLOWED_HEADER_FIELDS = new Set(['name', 'description', 'when_to_use', 'user-invocable', 'argument-hint']);
const LOAD_TIME_COMMAND = /(?:^[ \t]*(?:`{3,}|~{3,})!|^[ \t]*!(?:`{3,}|~{3,})|!\`[^`\r\n]+\`)/m;

const skillNamesIn = (root: string): string[] =>
  fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'SKILL.md'))).map((d) => d.name).sort();
const read = (name: string, root = SKILLS_ROOT): string => fs.readFileSync(path.join(root, name, 'SKILL.md'), 'utf-8');

function parseSkill(markdown: string): { fields: Record<string, unknown>; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(markdown);
  const parsed: unknown = match ? parse(match[1]) : null;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { fields: parsed as Record<string, unknown>, body: match![2] ?? '' } : null;
}

function headerViolations(skill: string, dirName: string, markdown: string): string[] {
  const parsed = parseSkill(markdown);
  if (!parsed) return [`${skill}: missing YAML frontmatter`];
  const { fields, body } = parsed;
  const issues = Object.keys(fields).filter((f) => !ALLOWED_HEADER_FIELDS.has(f)).map((f) => `${skill}: disallowed header field "${f}"`);
  if (fields.name !== dirName) issues.push(`${skill}: header field "name" must match "${dirName}"`);
  const nonempty = (key: string) => typeof fields[key] === 'string' && String(fields[key]).trim().length > 0;
  if (!nonempty('description')) issues.push(`${skill}: header field "description" must be a non-empty string`);
  if ('when_to_use' in fields && !nonempty('when_to_use')) issues.push(`${skill}: header field "when_to_use" must be a non-empty string`);
  if ('argument-hint' in fields && !nonempty('argument-hint')) issues.push(`${skill}: header field "argument-hint" must be a non-empty string`);
  if ('user-invocable' in fields && typeof fields['user-invocable'] !== 'boolean') issues.push(`${skill}: header field "user-invocable" must be a boolean`);
  const command = LOAD_TIME_COMMAND.exec(body);
  if (command) issues.push(`${skill}: body runs a command at load (${command[0].trim()})`);
  return issues;
}

const NAMES = skillNamesIn(SKILLS_ROOT);
const PROJECT_NAMES = skillNamesIn(PROJECT_SKILLS_ROOT);

it('holds packaged and project skill headers to load-safe fields and refuses load-time commands', () => {
  const headers = [
    ...NAMES.flatMap((n) => [...headerViolations(`packages/myco/skills/${n}`, n, read(n)), ...headerViolations(`plugins/myco/skills/${n}`, n, read(n, PLUGIN_SKILLS_ROOT))]),
    ...PROJECT_NAMES.flatMap((n) => {
      const md = read(n, PROJECT_SKILLS_ROOT);
      const over = String(parseSkill(md)?.fields.description ?? '').length > 1024 ? [`.agents/skills/${n}: description exceeds 1024 characters`] : [];
      return [...headerViolations(`.agents/skills/${n}`, n, md), ...over];
    }),
  ];
  expect(headers).toEqual([]);
});
