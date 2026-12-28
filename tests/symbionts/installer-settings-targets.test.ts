import crypto from 'node:crypto';
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadManifests, resolvePackageRoot } from '@myco/symbionts/detect.js';
import { MemberProvisionConflictError, SymbiontInstaller } from '@myco/symbionts/installer.js';
import { provisionGlobally, provisionBackup, provisionAgents, runProvision } from '@myco/cli/member.js';
import { keepCurrent } from '@myco/cli/member-keep-current.js';
import { writeDeploymentMembership } from '@myco/member/registry.js';

const SERVER = 'https://myco.example';
const statesFile = () => path.join(memberHome, 'member', `harness-report-${crypto.createHash('sha256').update(SERVER).digest('hex')}.sha256.states`);
const KEY = 'chat.tools.terminal.autoApprove';
const VALUE = { myco: true, 'myco-dev': true };
const saved = { HOME: process.env.HOME, MYCO_HOME: process.env.MYCO_HOME, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
let home: string;
let memberHome: string;
beforeEach(() => {
  process.exitCode = 0;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-settings-targets-'));
  memberHome = path.join(home, 'myco');
  Object.assign(process.env, { HOME: home, MYCO_HOME: memberHome, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), XDG_CONFIG_HOME: path.join(home, '.config') });
  writeDeploymentMembership({ serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'm1', joinedAt: 1, updatedAt: 1 }, { mycoHome: memberHome });
});
afterEach(() => {
  process.exitCode = 0;
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  fs.rmSync(home, { recursive: true, force: true });
});
const manifest = (name: string) => loadManifests().find(m => m.name === name)!;
const hooksFile = (name: string) => path.join(home, manifest(name).registration!.globalHooksTarget!.slice(2));
const install = (name: string) => provisionGlobally(name, null, memberHome, { serverUrl: SERVER });
function seed(name: string, value: unknown): { file: string; before: string; expected: string } {
  install(name);
  const file = hooksFile(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { hooks: { user: [{ command: 'user-hook' }] } };
  data.user = { unicode: '🍄', text: 'a,b{c}\\"d', nested: { [KEY]: VALUE } };
  const expected = JSON.stringify(data, null, '\t') + '\n\n';
  const entry = `"${KEY}" : ${JSON.stringify(value)},`;
  const before = expected.replace('{', '{' + entry);
  fs.writeFileSync(file, before);
  return { file, before, expected };
}

it.each(['cursor', 'copilot'])('refresh migrates %s exact values with byte preservation, backup and idempotence', name => {
  const { file, before, expected } = seed(name, VALUE);
  expect(runProvision(['--refresh'], { mycoHome: memberHome, cwd: home })).toBe(true);
  expect(fs.readFileSync(file, 'utf8')).toBe(expected);
  const backups = fs.readdirSync(path.join(memberHome, 'backups')).flatMap(folder => {
    const record = JSON.parse(fs.readFileSync(path.join(memberHome, 'backups', folder, 'manifest.json'), 'utf8'));
    return record.entries.filter((entry: { original: string }) => entry.original === file);
  });
  expect(backups).toHaveLength(1);
  expect(fs.readFileSync(backups[0].backup, 'utf8')).toBe(before);
  const stat = fs.statSync(file);
  const backup = provisionBackup(memberHome);
  provisionGlobally(name, null, memberHome, { serverUrl: SERVER, backup });
  expect(backup.pruneUnchanged()).toHaveLength(0);
  expect(fs.readFileSync(file, 'utf8')).toBe(expected);
  expect(fs.statSync(file).mtimeMs).toBe(stat.mtimeMs);
  expect(fs.statSync(file).ino).toBe(stat.ino);
});

it.each(['cursor', 'copilot'])('keeps %s user-changed values and reports them once across installer instances', name => {
  const { file, before } = seed(name, { ...VALUE, myco: false });
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    install(name);
    install(name);
    keepCurrent(memberHome, { binaryFound: binary => binary === name });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(KEY);
    expect(warn.mock.calls[0][0]).toContain(file);
  } finally { warn.mockRestore(); }
});

function copilotFile(raw: string): string {
  const file = hooksFile('copilot');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, raw);
  return file;
}

it.each(['{"x":1,"x":2,', '\ufeff{'])('isolates ambiguous retired Copilot settings and reports its file once (%s)', prefix => {
  install('claude-code');
  const file = copilotFile(prefix + `"${KEY}":${JSON.stringify(VALUE)}}`);
  const before = fs.readFileSync(file, 'utf8');
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    fs.unlinkSync(hooksFile('claude-code'));
    expect(() => keepCurrent(memberHome, { binaryFound: () => true })).not.toThrow();
    expect(() => runProvision(['--refresh'], { mycoHome: memberHome, cwd: home })).not.toThrow();
    expect(() => runProvision(['claude-code', '--server', SERVER], { mycoHome: memberHome, cwd: home })).not.toThrow();
    expect(() => provisionAgents(['claude-code'], memberHome, SERVER, null)).not.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(JSON.parse(fs.readFileSync(statesFile(), 'utf8'))['claude-code'].state).toBe('ready');
    const reports = [...stderr.mock.calls, ...warn.mock.calls].filter(([text]) => String(text).includes(file));
    expect(reports).toHaveLength(1);
    expect(String(reports[0][0])).toContain('Copilot');
  } finally { stderr.mockRestore(); warn.mockRestore(); }
});

it('isolates an unreadable retired settings file with a typed named refusal', () => {
  install('claude-code');
  const file = copilotFile(JSON.stringify({ [KEY]: VALUE }));
  const read = fs.readFileSync;
  const fail = spyOn(fs, 'readFileSync').mockImplementation(((name: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (String(name) === file) throw Object.assign(new Error('fixture unreadable'), { code: 'EACCES' });
    return Reflect.apply(read, fs, [name, ...args]);
  }) as typeof fs.readFileSync);
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const member = new SymbiontInstaller(manifest('copilot'), home, resolvePackageRoot(), false, memberHome);
    expect(() => member.retiredHookSettingsCurrent()).toThrow(MemberProvisionConflictError);
    expect(() => member.retiredHookSettingsCurrent()).toThrow(file);
    fs.unlinkSync(hooksFile('claude-code'));
    expect(() => keepCurrent(memberHome, { binaryFound: () => true })).not.toThrow();
    expect(() => runProvision(['--refresh'], { mycoHome: memberHome, cwd: home })).not.toThrow();
    expect(JSON.parse(fs.readFileSync(statesFile(), 'utf8'))['claude-code'].state).toBe('ready');
    expect(stderr.mock.calls.filter(([text]) => String(text).includes(file))).toHaveLength(1);
  } finally { fail.mockRestore(); stderr.mockRestore(); }
});
