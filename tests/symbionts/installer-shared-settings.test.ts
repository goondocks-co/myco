import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { SymbiontInstaller } from '@myco/symbionts/installer.js';
import { symbiontManifest } from '../helpers/symbiont-manifest.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const CLAUDE_MANIFEST = symbiontManifest({
  name: 'claude-code',
  displayName: 'Claude Code',
  binary: 'claude',
  configDir: '.claude',
  pluginRootEnvVar: 'CLAUDE_PLUGIN_ROOT',
  settingsPath: '.claude/settings.json',
  hookFields: { transcriptPath: 'transcript_path', lastResponse: 'last_assistant_message', sessionId: 'session_id' },
  registration: {
    hooksContainSettings: true,
    hooksTarget: '.claude/settings.json',
    mcpTarget: '.mcp.json',
    skillsTarget: '.claude/skills',
    settingsTarget: '.claude/settings.json', globalSettingsTarget: '~/.claude/settings.json',
    instructionsFile: 'CLAUDE.md',
  },
});

const CODEX_MANIFEST = symbiontManifest({
  name: 'codex',
  displayName: 'Codex',
  binary: 'codex',
  configDir: '.codex',
  pluginRootEnvVar: 'CODEX_PLUGIN_ROOT',
  settingsPath: '.codex/config.toml',
  hookFields: { transcriptPath: 'transcript_path', lastResponse: 'last_assistant_message', sessionId: 'session_id' },
  registration: {
    hooksTarget: '.codex/hooks.json',
    mcpTarget: '.codex/config.toml',
    mcpFormat: 'toml',
    skillsTarget: '.agents/skills',
    settingsTarget: '.codex/config.toml', globalSettingsTarget: '~/.codex/config.toml',
    settingsFormat: 'toml',
  },
});

/** Fixture content written as the opencode plugin.ts template in tests. */
const OPENCODE_PLUGIN_TEMPLATE_CONTENT = `// Managed by Myco. Regenerated on \`myco update\`.
import type { Plugin } from "@opencode-ai/plugin";
export const MycoPlugin: Plugin = async () => ({});
export default MycoPlugin;
`;

const OPENCODE_PACKAGE_TEMPLATE_CONTENT = `{
  "dependencies": {
    "@opencode-ai/plugin": "^1.1.59"
  }
}
`;

const HOOKS_TEMPLATE = {
  SessionStart: [
    {
      hooks: [
        { type: 'command', command: '{{mycoLauncher}} hook session-start --symbiont claude-code', timeout: 10 },
      ],
    },
  ],
  Stop: [
    {
      hooks: [
        { type: 'command', command: '{{mycoLauncher}} hook stop --symbiont claude-code', timeout: 30 },
      ],
    },
  ],
  PreCompact: [
    {
      hooks: [
        { type: 'command', command: '{{mycoLauncher}} hook pre-compact --symbiont claude-code', timeout: 5 },
      ],
    },
  ],
  PostCompact: [
    {
      hooks: [
        { type: 'command', command: '{{mycoLauncher}} hook post-compact --symbiont claude-code', timeout: 5 },
      ],
    },
  ],
};

const MCP_TEMPLATE = {
  myco: {
    type: 'stdio',
    command: '{{mycoBinary}}', args: ['mcp'],
  },
};

const settingsHomeBefore = process.env.HOME;
let projectRoot: string;
let packageRoot: string;
const originalMycoHome = process.env.MYCO_HOME;

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

/**
 * Deterministic, whitespace-free binary path pinned as the machine
 * `runtime.command` in `beforeEach`, so every hook-command the installer emits
 * resolves to a stable, assertable binary path instead of the test runner's
 * own `process.execPath`. Shared across the installHooks and direct-binary
 * suites.
 */
const PINNED_BINARY = '/opt/myco/bin/myco';

/** Pin the machine runtime command so the emitted binary path is stable. */
function pinRuntimeBinary(binary: string): void {
  fs.writeFileSync(path.join(installerMycoHome, 'runtime.command'), `${binary}\n`, 'utf-8');
}

function setupPackageRoot(): void {
  const claudeTemplateDir = path.join(packageRoot, 'src/symbionts/templates/claude-code');
  const cursorTemplateDir = path.join(packageRoot, 'src/symbionts/templates/cursor');
  const codexTemplateDir = path.join(packageRoot, 'src/symbionts/templates/codex');
  const copilotTemplateDir = path.join(packageRoot, 'src/symbionts/templates/copilot');
  const geminiTemplateDir = path.join(packageRoot, 'src/symbionts/templates/gemini');
  fs.mkdirSync(claudeTemplateDir, { recursive: true });
  fs.mkdirSync(cursorTemplateDir, { recursive: true });
  fs.mkdirSync(codexTemplateDir, { recursive: true });
  fs.mkdirSync(copilotTemplateDir, { recursive: true });
  fs.mkdirSync(geminiTemplateDir, { recursive: true });

  writeJson(path.join(claudeTemplateDir, 'hooks.json'), HOOKS_TEMPLATE);
  writeJson(path.join(claudeTemplateDir, 'mcp.json'), MCP_TEMPLATE);
  writeJson(path.join(claudeTemplateDir, 'settings.json'), {
    permissions: { allow: ['Bash(myco *)', 'Bash(myco:*)', 'Bash(myco-dev *)', 'Bash(myco-dev:*)'] },
  });
  writeJson(path.join(cursorTemplateDir, 'hooks.json'), {
    sessionStart: [{ command: '{{mycoLauncher}} hook session-start --symbiont cursor', type: 'command', timeout: 10 }],
    stop: [{ command: '{{mycoLauncher}} hook stop --symbiont cursor', type: 'command', timeout: 30 }],
    preCompact: [{ command: '{{mycoLauncher}} hook pre-compact --symbiont cursor', type: 'command', timeout: 5 }],
  });
  writeJson(path.join(cursorTemplateDir, 'mcp.json'), MCP_TEMPLATE);
  writeJson(path.join(cursorTemplateDir, 'settings.json'), {
    'chat.tools.terminal.autoApprove': { 'myco': true, 'myco-dev': true },
  });
  writeJson(path.join(codexTemplateDir, 'hooks.json'), {
    SessionStart: [{ hooks: [{ type: 'command', command: '{{mycoLauncher}} hook session-start --symbiont codex', timeout: 10 }] }],
    Stop: [{ hooks: [{ type: 'command', command: '{{mycoLauncher}} hook stop --symbiont codex', timeout: 30 }] }],
  });
  writeJson(path.join(codexTemplateDir, 'mcp.json'), {
    myco: { command: '{{mycoBinary}}', args: ['mcp'] },
  });
  writeJson(path.join(codexTemplateDir, 'settings.json'), {
    features: { hooks: true },
  });
  writeJson(path.join(copilotTemplateDir, 'hooks.json'), {
    SessionStart: [{ hooks: [{ type: 'command', command: '{{mycoLauncher}} hook session-start --symbiont copilot', timeout: 10 }] }],
    Stop: [{ hooks: [{ type: 'command', command: '{{mycoLauncher}} hook stop --symbiont copilot', timeout: 30 }] }],
    PreCompact: [{ hooks: [{ type: 'command', command: '{{mycoLauncher}} hook pre-compact --symbiont copilot', timeout: 5 }] }],
  });
  writeJson(path.join(copilotTemplateDir, 'mcp.json'), MCP_TEMPLATE);
  writeJson(path.join(copilotTemplateDir, 'settings.json'), {
    'chat.tools.terminal.autoApprove': { 'myco': true, 'myco-dev': true },
  });
  writeJson(path.join(geminiTemplateDir, 'hooks.json'), {
    SessionStart: [{ hooks: [{ name: 'myco-session-start', type: 'command', command: '{{mycoLauncher}} hook session-start --symbiont gemini', timeout: 10000 }] }],
    AfterAgent: [{ hooks: [{ name: 'myco-stop', type: 'command', command: '{{mycoLauncher}} hook stop --symbiont gemini', timeout: 30000 }] }],
    PreCompress: [{ hooks: [{ name: 'myco-pre-compact', type: 'command', command: '{{mycoLauncher}} hook pre-compact --symbiont gemini', timeout: 5000 }] }],
  });
  writeJson(path.join(geminiTemplateDir, 'mcp.json'), {
    myco: { command: '{{mycoBinary}}', args: ['mcp'] },
  });
  writeJson(path.join(geminiTemplateDir, 'settings.json'), {
    coreTools: ['ShellTool(myco *)', 'ShellTool(myco-dev *)'],
  });

  const windsurfTemplateDir = path.join(packageRoot, 'src/symbionts/templates/windsurf');
  fs.mkdirSync(windsurfTemplateDir, { recursive: true });
  writeJson(path.join(windsurfTemplateDir, 'hooks.json'), {
    pre_user_prompt: [{ command: '{{mycoLauncher}} hook user-prompt-submit --symbiont windsurf' }],
    post_cascade_response: [{ command: '{{mycoLauncher}} hook stop --symbiont windsurf' }],
  });

  const opencodeTemplateDir = path.join(packageRoot, 'src/symbionts/templates/opencode');
  fs.mkdirSync(opencodeTemplateDir, { recursive: true });
  fs.writeFileSync(path.join(opencodeTemplateDir, 'plugin.ts'), OPENCODE_PLUGIN_TEMPLATE_CONTENT, 'utf-8');
  fs.writeFileSync(path.join(opencodeTemplateDir, 'package.json'), OPENCODE_PACKAGE_TEMPLATE_CONTENT, 'utf-8');
  writeJson(path.join(opencodeTemplateDir, 'mcp.json'), {
    myco: { type: 'local', command: ['{{mycoBinary}}', 'mcp'] },
  });
  writeJson(path.join(opencodeTemplateDir, 'settings.json'), {
    permission: { bash: { 'myco *': 'allow', 'myco-dev *': 'allow' } },
  });

  writeJson(path.join(windsurfTemplateDir, 'settings.json'), {
    'windsurf.cascadeCommandsAllowList': ['myco', 'myco-dev'],
  });

  const skillDir = path.join(packageRoot, 'skills/myco');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# Test Skill\n');
}

let installerMycoHome: string;

beforeEach(() => {
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-installer-project-'));
  process.env.HOME = projectRoot;
  packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-installer-package-'));
  installerMycoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-installer-home-'));
  process.env.MYCO_HOME = installerMycoHome;
  pinRuntimeBinary(PINNED_BINARY);
  setupPackageRoot();
});

afterEach(() => {
  if (originalMycoHome === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = originalMycoHome;
  fs.rmSync(projectRoot, { recursive: true, force: true });
  fs.rmSync(packageRoot, { recursive: true, force: true });
  fs.rmSync(installerMycoHome, { recursive: true, force: true });
});

afterEach(() => { if (settingsHomeBefore === undefined) delete process.env.HOME; else process.env.HOME = settingsHomeBefore; });

describe('installSettings', () => {
  it('preserves existing settings', () => {
    const settingsDir = path.join(projectRoot, '.claude');
    fs.mkdirSync(settingsDir, { recursive: true });
    writeJson(path.join(settingsDir, 'settings.json'), {
      env: { FOO: 'bar' },
      permissions: { allow: ['Bash(git *)'] },
    });

    const installer = new SymbiontInstaller(CLAUDE_MANIFEST, projectRoot, packageRoot);
    installer.installSettings();

    const settings = readJson(path.join(settingsDir, 'settings.json'));
    expect((settings as Record<string, unknown>).env).toEqual({ FOO: 'bar' });
    expect((settings.permissions as { allow: string[] }).allow).toContain('Bash(git *)');
    expect((settings.permissions as { allow: string[] }).allow).toContain('Bash(myco-dev *)');
  });
});

describe('installSettings (TOML)', () => {
  it('preserves user-added sibling keys inside a Myco-managed section', () => {
    const codexDir = path.join(projectRoot, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, 'config.toml'),
      '[features]\nmy_user_flag = true\nother_flag = "yes"\n',
    );

    const installer = new SymbiontInstaller(CODEX_MANIFEST, projectRoot, packageRoot);
    installer.installSettings();

    const content = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf-8');
    expect(content).toContain('my_user_flag = true');
    expect(content).toContain('other_flag = "yes"');
    expect(content).toContain('hooks = true');
  });
});

describe('uninstallSettings (TOML)', () => {
  it('preserves sibling feature flags in [features]', () => {
    const codexDir = path.join(projectRoot, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, 'config.toml'),
      '[features]\nsome_other_flag = true\n',
    );

    const installer = new SymbiontInstaller(CODEX_MANIFEST, projectRoot, packageRoot);
    installer.installSettings();
    installer.uninstallSettings();

    const content = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf-8');
    expect(content).toContain('[features]');
    expect(content).toContain('some_other_flag = true');
    expect(content).not.toContain('hooks = true');
  });

  it('preserves pre-existing user [features].hooks across install + uninstall', () => {
    const codexDir = path.join(projectRoot, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const userOriginal = '[user]\nsome_existing_setting = true\n\n[features]\nhooks = true\n';
    fs.writeFileSync(path.join(codexDir, 'config.toml'), userOriginal);

    const installer = new SymbiontInstaller(CODEX_MANIFEST, projectRoot, packageRoot);
    installer.installSettings();
    installer.uninstallSettings();

    const content = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf-8');
    expect(content).toContain('[user]');
    expect(content).toContain('some_existing_setting = true');
    expect(content).toContain('[features]');
    expect(content).toContain('hooks = true');
    expect(fs.existsSync(path.join(process.env.MYCO_HOME!, 'installer-audit', 'codex-global-settings.json'))).toBe(false);
  });
});