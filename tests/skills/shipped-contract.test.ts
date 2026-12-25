import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { issueExternalGrant } from '@myco-server-worker/auth/grants.js';
import worker from '@myco-server-worker/index.js';
import { RUN_TOOLS, SERVED_TOOLS, SPORE_WRITE_TOOL } from '@myco-server-worker/core/tool-catalogue.js';
import { COMMANDS, helpForCommand } from '@myco/cli/command-registry.js';
import { MEMBER_COMMANDS } from '@myco/cli/member.js';
import { scanForContamination } from '@myco/skills/contamination.js';
import { SHIPPED_SKILLS_DIR, SHIPPED_SKILL_LISTING_MAX_BYTES, SHIPPED_SKILL_LISTING_TOTAL_MAX_BYTES, SHIPPED_SKILL_MAX_LINES } from '@myco/skills/names.js';
import { WHITESPACE_PATH_REFUSAL } from '@myco/symbionts/installer.js';
import { envelope, memberPost, publishFixture, sqliteEnv } from '../myco-server/helpers/fixtures.js';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SKILLS_ROOT = path.join(REPO_ROOT, 'packages/myco', SHIPPED_SKILLS_DIR);
const PLUGIN_SKILLS_ROOT = path.join(REPO_ROOT, 'plugins/myco', SHIPPED_SKILLS_DIR);
const PROJECT_SKILLS_ROOT = path.join(REPO_ROOT, '.agents/skills');
const ALLOWED_HEADER_FIELDS = new Set(['name', 'description', 'when_to_use', 'user-invocable', 'argument-hint']);
const LOAD_TIME_COMMAND = /(?:^[ \t]*(?:`{3,}|~{3,})!|^[ \t]*!(?:`{3,}|~{3,})|!\`[^`\r\n]+\`)/m;
const REPO_PATH_ROOT = /^(?:packages|docs|scripts|tests|plugins|\.agents|\.claude|\.cline|\.github|src|member|symbionts|core|api|db|mcp|cli|runner|server)\//;
const NON_REPO_FILES = new Set(['SKILL.md', 'cutover.json', 'install.json', 'record.json', 'recovery.json', 'restore.md', 'wrangler.deploy.toml', 'worker/worker.js']);
const FILE_EXT = /\.(?:ts|tsx|mjs|cjs|js|md|json|toml|sh|ps1|sql|ya?ml)$/;

const skillNamesIn = (root: string): string[] =>
  fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'SKILL.md'))).map((d) => d.name).sort();
const markdownFilesIn = (root: string): string[] =>
  fs.readdirSync(root, { recursive: true }).map(String).filter((file) => file.endsWith('.md')).sort();
const bytes = (s: string): number => new TextEncoder().encode(s).length;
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

function projectPathViolations(label: string, skillDir: string, markdown: string): string[] {
  const candidates = new Set<string>();
  for (const m of markdown.matchAll(/`([^`\n]+)`/g)) for (const raw of m[1].trim().split(/\s+/)) {
    const cleaned = raw.replace(/^[([{]+|[)\]},.;:]+$/g, '').replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, '').replace(/\/+$/, '');
    if (cleaned && !NON_REPO_FILES.has(cleaned) && !/^[~/$<@]|[*{}<>]|^\.myco\//.test(cleaned) && (REPO_PATH_ROOT.test(cleaned) || FILE_EXT.test(cleaned) || cleaned === 'Makefile')) candidates.add(cleaned);
  }
  for (const m of markdown.matchAll(/https:\/\/github\.com\/goondocks-co\/myco\/blob\/main\/([A-Za-z0-9._/-]+)/g)) candidates.add(m[1]);
  for (const m of markdown.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) if (!/^[a-z]+:/i.test(m[1]) && !m[1].startsWith('/')) candidates.add(path.relative(REPO_ROOT, path.resolve(skillDir, m[1])));
  return [...candidates].filter((rel) => !fs.existsSync(path.join(REPO_ROOT, rel))).map((rel) => `${label}: missing repository path "${rel}"`);
}

async function buildCliSurface() {
  const flagsIn = (text: string) => new Set([...text.matchAll(/--[a-z][a-z0-9.-]*/g)].map((m) => m[0]).concat(['--help']));
  const help = new Map<string, string>();
  for (const name of Object.keys(COMMANDS).filter((k) => !k.startsWith('-'))) help.set(name, await helpForCommand(name));
  const topFlags = new Map([...help].map(([name, text]) => [name, flagsIn(text)]));
  const allFlags = new Set<string>([...Object.keys(COMMANDS).filter((k) => k.startsWith('--')), ...flagsIn(fs.readFileSync(path.join(REPO_ROOT, 'docs/install.sh'), 'utf8')), ...[...topFlags.values()].flatMap((flags) => [...flags])]);
  const subcommands = new Map<string, Map<string, Set<string>>>([
    ['member', new Map(Object.entries(MEMBER_COMMANDS).map(([op, reg]) => [op, flagsIn(reg.help)]))],
    ['tool', new Map([['list', topFlags.get('tool')!], ['call', topFlags.get('tool')!]])],
    ['config', new Map([['get', topFlags.get('config')!]])],
  ]);
  for (const [verb, pattern] of [['runner', /^  myco runner ([a-z][a-z-]*)\b/], ['worker', /^myco worker ([a-z][a-z-]*)\b/], ['server', /^  ([a-z][a-z-]*)\b/]] as const) {
    const subs = new Map<string, Set<string>>();
    let current: string | null = null;
    for (const line of help.get(verb)!.split('\n')) {
      const head = pattern.exec(line);
      if (head) { current = head[1]; subs.set(current, new Set([...(subs.get(current) ?? []), ...flagsIn(line)])); }
      else if (current && /^\s{4,}\S/.test(line)) flagsIn(line).forEach((flag) => subs.get(current!)!.add(flag));
      else if (!line.trim()) current = null;
    }
    subcommands.set(verb, subs);
  }
  return { commands: new Set(Object.keys(COMMANDS)), subcommands, topFlags, allFlags };
}

function cliAndToolViolations(label: string, markdown: string, cli: Awaited<ReturnType<typeof buildCliSurface>>, allowedTools: ReadonlySet<string>): string[] {
  const issues = [...markdown.matchAll(/\bmyco_[a-z0-9_]+\b/g)].filter((m) => !allowedTools.has(m[0])).map((m) => `${label}: unknown tool "${m[0]}"`);
  const fenced = [...markdown.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].flatMap((fence) => fence[1].split('\n'));
  const invocations = [...fenced.flatMap((line) => line.trim().replace(/^#\s*/, '').split(/\s*(?:&&|;|\|\|)\s*/)), ...[...markdown.matchAll(/`([^`\n]+)`/g)].map((m) => m[1])]
    .flatMap((part) => { const m = /^(?:myco|"\$(?:artifact|MYCO_HOME\/bin\/myco)")\s+(.+)$/.exec(part.trim()); return m ? [m[1]] : []; });
  for (const inv of invocations) {
    const tokens = inv.replace(/\[|\]/g, ' ').trim().split(/\s+/).filter(Boolean);
    const verb = tokens[0];
    if (!verb || verb.startsWith('<') || verb.startsWith('-')) continue;
    if (!cli.commands.has(verb)) { issues.push(`${label}: unknown command "myco ${verb}"`); continue; }
    const subs = cli.subcommands.get(verb);
    const sub = subs ? tokens[1] : undefined;
    if (subs && sub && !sub.startsWith('<') && !sub.startsWith('-') && !subs.has(sub)) { issues.push(`${label}: unknown subcommand "myco ${verb} ${sub}"`); continue; }
    const allowedFlags = subs && sub && subs.has(sub) ? subs.get(sub)! : cli.topFlags.get(verb) ?? new Set<string>();
    for (const flag of inv.matchAll(/--[a-z][a-z0-9.-]*/g)) if (!allowedFlags.has(flag[0])) issues.push(`${label}: unknown flag "${flag[0]}" in "myco ${inv}"`);
  }
  for (const inline of markdown.split('\n').filter((line) => !/\brefused\b/i.test(line)).flatMap((line) => [...line.matchAll(/`([^`\n]*--[a-z][a-z0-9.-]*[^`\n]*)`/g)])) {
    if (/^(?:myco|git|npm|npx|node|bun|tsc|claude|codex|wrangler|curl)\b/.test(inline[1].trim())) continue;
    for (const flag of inline[1].matchAll(/--[a-z][a-z0-9.-]*/g)) if (!cli.allFlags.has(flag[0])) issues.push(`${label}: unknown flag "${flag[0]}"`);
  }
  return issues;
}

const NAMES = skillNamesIn(SKILLS_ROOT);
const PROJECT_NAMES = skillNamesIn(PROJECT_SKILLS_ROOT);

it('holds packaged and project skill headers to load-safe fields and refuses load-time commands', () => {
  expect(NAMES).toEqual(['myco', 'myco-handoff', 'myco-okf', 'myco-rules', 'myco-setup']);
  expect(skillNamesIn(PLUGIN_SKILLS_ROOT)).toEqual(NAMES);
  expect(PROJECT_NAMES).toEqual(['building-myco-discipline', 'debug-capture', 'dogfood-worktree', 'myco-outcome-tasks', 'myco-server-debugging', 'myco-server-provisioning', 'myco-settings']);
  const headers = [
    ...NAMES.flatMap((n) => [...headerViolations(`packages/myco/skills/${n}`, n, read(n)), ...headerViolations(`plugins/myco/skills/${n}`, n, read(n, PLUGIN_SKILLS_ROOT))]),
    ...PROJECT_NAMES.flatMap((n) => {
      const md = read(n, PROJECT_SKILLS_ROOT);
      const over = String(parseSkill(md)?.fields.description ?? '').length > 1024 ? [`.agents/skills/${n}: description exceeds 1024 characters`] : [];
      return [...headerViolations(`.agents/skills/${n}`, n, md), ...over];
    }),
  ];
  expect(headers).toEqual([]);
  expect(headerViolations('packages/myco/skills/myco-setup', 'myco-setup', '---\nname: myco-setup\ndescription: Setup\nallowed-tools: Read, Bash\n---\n# Setup\n')).toEqual(['packages/myco/skills/myco-setup: disallowed header field "allowed-tools"']);
  expect(headerViolations('.agents/skills/debug-capture', 'debug-capture', '---\nname: debug-capture\ndescription: Debug\nallowed-tools: Read\n---\n# Debug\n')).toEqual(['.agents/skills/debug-capture: disallowed header field "allowed-tools"']);
  expect(headerViolations('packages/myco/skills/myco', 'myco', '---\nname: myco\ndescription: Memory\n---\n!`git status`\n')).toEqual(['packages/myco/skills/myco: body runs a command at load (!`git status`)']);
});

describe('the skills that ship with Myco', () => {
  for (const name of NAMES) it(`${name} fits listing, line, contamination and own-file bounds`, () => {
    const markdown = read(name);
    const fields = parseSkill(markdown)?.fields ?? {};
    const listing = bytes(String(fields.description ?? '')) + bytes(String(fields.when_to_use ?? ''));
    expect(typeof fields.when_to_use === 'string' && listing > 0 && listing <= SHIPPED_SKILL_LISTING_MAX_BYTES && markdown.split('\n').length <= SHIPPED_SKILL_MAX_LINES).toBe(true);
    expect(scanForContamination(markdown).hard.map((span) => span.kind)).toEqual([]);
    const dir = path.join(SKILLS_ROOT, name);
    const missing = markdownFilesIn(dir).flatMap((rel) => [...fs.readFileSync(path.join(dir, rel), 'utf8').matchAll(/(?:`|\]\()((?:references|scripts)\/[A-Za-z0-9._/-]+)/g)].map((m) => m[1]).filter((target) => !fs.existsSync(path.join(dir, target))));
    expect(missing).toEqual([]);
  });
  it('fits the listing budget for every entry added together', () => {
    const total = NAMES.reduce((sum, n) => { const f = parseSkill(read(n))?.fields ?? {}; return sum + bytes(String(f.description ?? '')) + bytes(String(f.when_to_use ?? '')); }, 0);
    expect(total).toBeLessThanOrEqual(SHIPPED_SKILL_LISTING_TOTAL_MAX_BYTES);
  });
});

it('links all seven project skills cleanly for Claude Code and Cline and holds project skill paths to the repository', () => {
  for (const dir of ['.claude/skills', '.cline/skills']) {
    const absDir = path.join(REPO_ROOT, dir);
    const gitignore = fs.readFileSync(path.join(absDir, '.gitignore'), 'utf8');
    expect(fs.readdirSync(absDir).filter((entry) => entry !== '.gitignore').sort()).toEqual([...PROJECT_NAMES]);
    expect(gitignore).not.toMatch(/generated skills/i);
    for (const name of PROJECT_NAMES) {
      const link = path.join(absDir, name);
      expect(fs.lstatSync(link).isSymbolicLink() && fs.realpathSync(link) === fs.realpathSync(path.join(PROJECT_SKILLS_ROOT, name)) && gitignore.includes(`!${name}`)).toBe(true);
    }
  }
  const missing = PROJECT_NAMES.flatMap((n) => markdownFilesIn(path.join(PROJECT_SKILLS_ROOT, n)).flatMap((rel) => {
    const file = path.join(PROJECT_SKILLS_ROOT, n, rel);
    return projectPathViolations(`.agents/skills/${n}/${rel}`, path.dirname(file), fs.readFileSync(file, 'utf8'));
  }));
  expect(missing).toEqual([]);
  expect(projectPathViolations('.agents/skills/debug-capture/SKILL.md', path.join(PROJECT_SKILLS_ROOT, 'debug-capture'), 'Read `docs/nonexistent-architecture-guide.md`.')).toEqual(['.agents/skills/debug-capture/SKILL.md: missing repository path "docs/nonexistent-architecture-guide.md"']);
});

it('holds every packaged and project skill to registered CLI commands, subcommands, flags and existing tools', async () => {
  const cli = await buildCliSurface();
  const served = new Set<string>([...SERVED_TOOLS, SPORE_WRITE_TOOL]), projectTools = new Set<string>([...served, ...RUN_TOOLS]);
  expect([
    ...markdownFilesIn(SKILLS_ROOT).flatMap((rel) => cliAndToolViolations(`packages/myco/skills/${rel}`, fs.readFileSync(path.join(SKILLS_ROOT, rel), 'utf8'), cli, served)),
    ...markdownFilesIn(PROJECT_SKILLS_ROOT).flatMap((rel) => cliAndToolViolations(`.agents/skills/${rel}`, fs.readFileSync(path.join(PROJECT_SKILLS_ROOT, rel), 'utf8'), cli, projectTools)),
  ]).toEqual([]);
  expect(cliAndToolViolations('test', 'Run `myco nonexistent`, `myco server bogus`, `myco setup --bogus`, `myco server github-app --private-key-file k.pem` and `myco_nonexistent`.', cli, served)).toEqual([
    'test: unknown tool "myco_nonexistent"', 'test: unknown command "myco nonexistent"', 'test: unknown subcommand "myco server bogus"', 'test: unknown flag "--bogus" in "myco setup --bogus"',
  ]);
});

it('keeps the Deployment catalogue free of bodies and pins setup journeys and installer refusals to their sources', () => {
  const cataloguePath = path.join(REPO_ROOT, 'packages/myco-shared/src/skills.generated.ts');
  const catalogue = fs.readFileSync(cataloguePath, 'utf-8');
  expect(catalogue.includes('SHIPPED_SKILLS') && !catalogue.includes('"content"') && fs.statSync(cataloguePath).size < 32_768).toBe(true);
  for (const name of NAMES) {
    const heading = /^# (.+)$/m.exec(read(name))?.[1];
    expect({ name, heading: heading !== undefined, bodyLeaked: catalogue.includes(`# ${heading}`) }).toEqual({ name, heading: true, bodyLeaked: false });
  }
  const setup = read('myco-setup');
  for (const expected of [
    'Setup handles new owners, joining, running work and moving 1.4 history.', 'myco setup --join <address>', 'myco setup --create cloudflare', 'myco setup --create local',
    'myco setup --cutover\n```\n\nSetup guides the move, previews changes and resumes after interruption.', 'For the manual path, sign in to the chosen Deployment and preview:',
    'myco cutover --dry-run', 'Use `--no-cutover` to leave the move pending.', 'Repeat `--route <projectId>=<url>`', '`--skip <projectId>`',
    'on the manual cutover command, `--map <old-dir>=<repo-root>`', "On an always-on machine, run `myco setup` and choose **Run Myco's work**.", 'myco setup --runner <address>',
    'path with no spaces', 'whitespace', "could not determine this machine's processor architecture",
  ]) expect(setup).toContain(expected);
  expect(fs.readFileSync(path.join(REPO_ROOT, 'docs/install.ps1'), 'utf-8')).toContain("Could not determine this machine's processor architecture; nothing was installed.");
  expect(WHITESPACE_PATH_REFUSAL.slice(WHITESPACE_PATH_REFUSAL.indexOf('Move Myco')).length).toBeGreaterThan(20);
});

it('admits the shipped tool examples with their placeholders bound to live records', async () => {
  const f = sqliteEnv();
  try {
    const credential = await issueMemberToken(f.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const key = await issueExternalGrant(f.db, { projectId: 'proj_1' }, 'review bot', 'mem_machine_1', Date.now());
    const call = async (name: string, args: Record<string, unknown>) => {
      // The tool only an access key is offered is called with one.
      const token = name === SPORE_WRITE_TOOL ? key.key : credential.token;
      const response = await worker.fetch(memberPost(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, '/mcp'), f.env);
      const body = await response.json() as any;
      expect(body.error, JSON.stringify({ name, args, body })).toBeUndefined();
      const result = body.result?.structuredContent?.result;
      expect(result?.ok, JSON.stringify({ name, args, result })).not.toBe(false);
      return result;
    };
    expect((await worker.fetch(memberPost(credential.token, envelope()), f.env)).status).toBe(200);
    await publishFixture(f);
    const base = { project: 'proj_1', session_id: 'sess_1' };
    const seed = () => call('myco_spores', { ...base, op: 'save', type: 'gotcha', content: 'Fixture knowledge.', agent_line: 'When using this fixture, retain its evidence.' });
    const plan = await call('myco_plans', { ...base, op: 'save', plan_key: 'example', content: '# Example' });
    let examples = 0;
    for (const relative of markdownFilesIn(SKILLS_ROOT)) {
      const markdown = fs.readFileSync(path.join(SKILLS_ROOT, relative), 'utf8');
      const calls: { name: string; json: string }[] = [];
      const consumed: { start: number; end: number }[] = [];
      for (const m of markdown.matchAll(/(myco_[a-z_]+)\s*(?:\(\s*)?(?=\{)/g)) {
        const start = m.index! + m[0].length;
        let json: string | undefined;
        for (let end = markdown.indexOf('}', start); end !== -1; end = markdown.indexOf('}', end + 1)) {
          try { JSON.parse(markdown.slice(start, end + 1)); json = markdown.slice(start, end + 1); break; } catch { /* JSON continues */ }
        }
        expect(json, `${relative}: ${m[1]} example must be JSON`).toBeDefined();
        calls.push({ name: m[1], json: json! });
        consumed.push({ start: m.index!, end: start + json!.length + (/^\s*\)/.exec(markdown.slice(start + json!.length))?.[0].length ?? 0) });
      }
      for (const m of markdown.matchAll(/myco tool call (myco_[a-z_]+)[^\n]*--input '([^']+)'/g)) { expect(m[0]).toContain('--credential registry'); calls.push({ name: m[1], json: m[2] }); }
      for (const m of markdown.matchAll(/<<'EOF'\n([\s\S]*?)\nEOF\n(myco tool call (myco_[a-z_]+)[^\n]+)/g)) { expect(m[2]).toContain('--credential registry'); calls.push({ name: m[3], json: m[1] }); }
      for (const fence of markdown.matchAll(/^[ \t]*(`{3,}|~{3,})json[ \t]*\r?\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm)) {
        const start = fence.index! + fence[0].indexOf('\n') + 1;
        let remaining = fence[2];
        const ranges = consumed.filter((r) => r.start >= start && r.end <= start + fence[2].length);
        expect(ranges.length, `${relative}: fenced json must contain a consumed tool example`).toBeGreaterThan(0);
        for (const r of ranges.reverse()) remaining = remaining.slice(0, r.start - start) + remaining.slice(r.end - start);
        expect(remaining.trim(), `${relative}: fenced json must be consumed as a tool example`).toBe('');
      }
      for (const example of calls) {
        const old = await seed(), next = await seed();
        const bound = (key: string, value: string) => key === 'project' ? base.project : key === 'session_id' || key === 'session' ? base.session_id : key === 'id' ? (example.name === 'myco_plans' ? plan.id : example.name === 'myco_sessions' ? base.session_id : old.id) : key === 'old_spore_id' ? old.id : key === 'new_spore_id' ? next.id : value.replace(/<[^>]+>/g, 'example');
        const args = JSON.parse(example.json, (key, value) => typeof value === 'string' && value.includes('<') ? bound(key, value) : value);
        await call(example.name, args);
        examples++;
      }
    }
    expect(examples).toBeGreaterThan(0);
  } finally { f.sqlite.close(); }
});
