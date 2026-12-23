import type { CaptureRule } from '@goondocks/myco-shared/capture-rule-schema';
/**
 * Codegen: packages/myco/src/hooks/hook-config.generated.ts
 *
 * Every Myco hook runs in a short-lived Node process; cursor in particular
 * fires hooks on nearly every keystroke. Parsing the symbiont YAML manifests
 * + running Zod validation at hook startup was the single largest per-hook
 * cost on feat/steering-prompt-capture. The manifests are static at runtime
 * — they ship inside the dist bundle and never change outside of development
 * — so bake the hook-relevant subset into TypeScript at build time.
 *
 * Only the fields hooks actually read make it into the generated const:
 *   - identity the hook uses to detect its symbiont (pluginRootEnvVar,
 *     configDir) and the hookFields mapping that normalizes its stdin
 *   - hookEvents — per harness event, the Myco hook the template wires and
 *     the timeout the template declares for it (symbionts/templates/<sym>/hooks.json)
 *   - capture.planDirs / capture.planTags / capture.transcriptDiscovery
 *   - the capability flags hook responses are gated on
 *   - registration.hookResponse (format + fieldNames)
 *   - capture.prompts (shapes, resetBoundaries, interruptMarker)
 *   - capture.rules
 *
 * Skills, MCP targets, hook-target paths, installer fields, etc. live
 * outside the hook hot path and stay loaded through loadManifests() for
 * the installer / daemon / UI.
 *
 * The generator is importable: `renderHookConfigSources()` returns both
 * outputs as strings so `tests/meta/hook-config-generated-fresh.test.ts`
 * can regenerate in memory and compare against the committed files.
 * Writing happens only when this file is the process entry.
 *
 * Run manually via: npx tsx packages/myco/scripts/gen-hook-config.ts
 * Wired into npm: `npm run codegen` runs automatically before `npm run build`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { HookHostManifestSchema, resolvePromptIdentity, SymbiontManifestSchema, type SymbiontManifest } from '../src/symbionts/manifest-schema.js';
import type { PromptIdentityDeclaration } from '@goondocks/myco-shared/prompt-identity';
import { hookNameInCommand } from '../src/member/constants.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, '..');
const SHARED_HOOK_PART_MIN_CHARS = 80;
const MANIFESTS_DIR = path.resolve(PACKAGE_ROOT, 'src/symbionts/manifests');
const HOSTS_DIR = path.resolve(PACKAGE_ROOT, 'src/symbionts/hosts');
const TEMPLATES_DIR = path.resolve(PACKAGE_ROOT, 'src/symbionts/templates');
const OUTPUT_PATH = path.resolve(PACKAGE_ROOT, 'src/hooks/hook-config.generated.ts');
const FULL_MANIFESTS_OUTPUT_PATH = path.resolve(PACKAGE_ROOT, 'src/symbionts/manifests.generated.ts');
const CAPTURE_RULES_OUTPUT_PATH = path.resolve(PACKAGE_ROOT, '../myco-shared/src/capture-rules.generated.ts');
const RESUME_COMMANDS_OUTPUT_PATH = path.resolve(PACKAGE_ROOT, '../myco-shared/src/resume-commands.generated.ts');
const PREAMBLE_OUTPUT_PATH = path.resolve(PACKAGE_ROOT, 'src/cli/launch-preamble.generated.ts');
const ANY_AGENT_RULES_OUTPUT_PATH = path.resolve(PACKAGE_ROOT, '../myco-shared/src/any-agent-rules.generated.ts');
const RUNNER_HARNESSES_OUTPUT_PATH = path.resolve(PACKAGE_ROOT, '../myco-shared/src/runner-harnesses.generated.ts');
const WORKER_HARNESSES_OUTPUT_PATH = path.resolve(PACKAGE_ROOT, 'src/runner/harnesses.generated.ts');
const STEP_WORDS_OUTPUT_PATH = path.resolve(PACKAGE_ROOT, '../myco-shared/src/runner-step-words.generated.ts');

/** One harness event: the Myco hook its template wires and the declared timeout (seconds). */
export interface HookEventEntry {
  hook: string;
  timeout?: number;
}

interface HookConfigEntry {
  pluginRootEnvVar: string;
  configDir: string;
  hookFields: SymbiontManifest['hookFields'];
  hookEvents: Record<string, HookEventEntry>;
  planDirs: string[];
  planTags: string[];
  capabilities: {
    preToolUseInjection: boolean;
    sessionStartInjection: boolean;
  sessionStartOnce: boolean;
    subagentStartInjection: boolean;
    postToolUseInjection: boolean;
  promptRecallToolDelivery: boolean;
  promptSubmitInjection: boolean;
    turnRowSource: 'hook' | 'transcript';
    subagentRowSource?: 'hook' | 'transcript';
    transcriptFidelity: 'full' | 'no_tool_results';
  };
  transcriptDiscovery?: unknown;
  subagentTranscripts?: string;
  transcriptWrites?: 'rewritten';
  hookResponse?: unknown;
  mcpReconnectNotice?: string;
  capturePrompts?: unknown;
  captureRules?: unknown;
  notificationEnvelopes?: string[];
  subagentParentPath?: string;
  subagentThreadIdPath?: string;
  subagentLabelPath?: string;
  promptsFromTranscript?: boolean;
  compactionStart?: { field: string; equals: string };
  settingsFolder?: { path: string; variable: string; exclusive?: boolean; carries?: Record<string, string> };
  planWriteTools?: ReadonlyArray<{ tool: string; pathField: string; extract?: 'patch' }>;
  promptIdentity: PromptIdentityDeclaration;
}

/** The prompt identity a manifest declares, its kind derived where its turn-row source decides it. */
function promptIdentityFor(manifest: SymbiontManifest): PromptIdentityDeclaration {
  const resolved = resolvePromptIdentity(manifest.promptIdentity, manifest.capabilities?.turnRowSource ?? 'hook');
  if (!resolved.ok) throw new Error(`${manifest.name}: ${resolved.reason}`);
  return resolved.declaration;
}

/**
 * Walk a symbiont's hooks.json template and collect, per harness event name,
 * the Myco hook it runs and the timeout it declares. Templates differ in
 * nesting (Claude Code wraps commands in matcher groups under a `hooks`
 * array; Antigravity nests its events under a `myco` key; Cursor and Windsurf
 * list commands directly), so the walk keys an entry by the nearest enclosing
 * object key that is not the `hooks` wrapper. Two entries for one event must
 * agree on hook and timeout, and every event that wires one hook name must
 * declare the same timeout (a hook process knows its hook name, not the
 * harness event, so a budget read by hook name has exactly one answer); a
 * template that disagrees with itself is a generator error, not a silent pick.
 */
export function collectHookEvents(template: unknown, templatePath: string): Record<string, HookEventEntry> {
  const collected: Record<string, HookEventEntry> = {};
  const timeoutByHook = new Map<string, number | undefined>();
  const visit = (node: unknown, event: string | undefined): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, event);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (typeof record.command === 'string') {
      const hook = hookNameInCommand(record.command);
      if (!hook) throw new Error(`${templatePath}: command does not name a myco hook: ${record.command}`);
      if (!event) throw new Error(`${templatePath}: hook command outside any event key: ${record.command}`);
      const entry: HookEventEntry = { hook };
      if (typeof record.timeout === 'number') entry.timeout = record.timeout;
      const existing = collected[event];
      if (existing && (existing.hook !== entry.hook || existing.timeout !== entry.timeout)) {
        throw new Error(`${templatePath}: event ${event} wires conflicting hook entries`);
      }
      if (timeoutByHook.has(entry.hook) && timeoutByHook.get(entry.hook) !== entry.timeout) {
        throw new Error(`${templatePath}: hook ${entry.hook} is wired with different timeouts across events`);
      }
      timeoutByHook.set(entry.hook, entry.timeout);
      collected[event] = entry;
      return;
    }
    for (const [key, value] of Object.entries(record)) {
      visit(value, key === 'hooks' ? event : key);
    }
  };
  visit(template, undefined);
  const sorted: Record<string, HookEventEntry> = {};
  for (const event of Object.keys(collected).sort()) sorted[event] = collected[event];
  return sorted;
}

function loadHookEvents(symbiontName: string): Record<string, HookEventEntry> {
  const templatePath = path.join(TEMPLATES_DIR, symbiontName, 'hooks.json');
  if (!fs.existsSync(templatePath)) return {};
  const template: unknown = JSON.parse(fs.readFileSync(templatePath, 'utf-8'));
  return collectHookEvents(template, path.relative(PACKAGE_ROOT, templatePath));
}

function loadManifestsSorted(): SymbiontManifest[] {
  if (!fs.existsSync(MANIFESTS_DIR)) {
    throw new Error(`manifests directory missing: ${MANIFESTS_DIR}`);
  }
  const files = fs.readdirSync(MANIFESTS_DIR)
    .filter((f) => f.endsWith('.yaml'))
    .sort();
  if (files.length === 0) {
    throw new Error(`no YAML manifests found in ${MANIFESTS_DIR}`);
  }
  return files.map((file) => {
    const raw = YAML.parse(fs.readFileSync(path.join(MANIFESTS_DIR, file), 'utf-8'));
    return SymbiontManifestSchema.parse(raw);
  });
}

function hookConfigEntryFor(manifest: SymbiontManifest): HookConfigEntry {
  const entry: HookConfigEntry = {
    pluginRootEnvVar: manifest.pluginRootEnvVar,
    configDir: manifest.configDir,
    hookFields: manifest.hookFields,
    hookEvents: loadHookEvents(manifest.name),
    planDirs: manifest.capture?.planDirs ?? [],
    planTags: manifest.capture?.planTags ?? [],
    capabilities: {
      preToolUseInjection: manifest.capabilities?.preToolUseInjection === true,
      sessionStartInjection: manifest.capabilities?.sessionStartInjection === true,
      sessionStartOnce: manifest.capabilities?.sessionStartOnce === true,
      subagentStartInjection: manifest.capabilities?.subagentStartInjection === true,
      postToolUseInjection: manifest.capabilities?.postToolUseInjection === true,
      promptRecallToolDelivery: manifest.capabilities?.promptRecallToolDelivery === true,
      promptSubmitInjection: manifest.capabilities?.promptSubmitInjection !== false,
      turnRowSource: manifest.capabilities?.turnRowSource ?? 'hook',
      ...(manifest.capabilities?.subagentRowSource === undefined ? {} : { subagentRowSource: manifest.capabilities.subagentRowSource }),
      transcriptFidelity: manifest.capabilities?.transcriptFidelity ?? 'full',
    },
    promptIdentity: promptIdentityFor(manifest),
  };
  if (manifest.capture?.transcriptDiscovery) {
    entry.transcriptDiscovery = manifest.capture.transcriptDiscovery;
  }
  if (manifest.capture?.subagentTranscripts) entry.subagentTranscripts = manifest.capture.subagentTranscripts;
  if (manifest.capture?.transcriptWrites === 'rewritten') entry.transcriptWrites = 'rewritten';
  const hookResponse = manifest.registration?.hookResponse;
  if (hookResponse) entry.hookResponse = hookResponse;
  if (manifest.registration?.memberMcpReconnectNotice) entry.mcpReconnectNotice = manifest.registration.memberMcpReconnectNotice;
  const capturePrompts = manifest.capture?.prompts;
  if (capturePrompts) entry.capturePrompts = capturePrompts;
  const captureRules = manifest.capture?.rules;
  if (captureRules && captureRules.length > 0) entry.captureRules = captureRules;
  const notificationEnvelopes = manifest.capture?.notificationEnvelopes;
  if (notificationEnvelopes !== undefined && notificationEnvelopes.length > 0) entry.notificationEnvelopes = notificationEnvelopes;
  if (manifest.capture?.subagentParentPath) entry.subagentParentPath = manifest.capture.subagentParentPath;
  if (manifest.capture?.subagentThreadIdPath) entry.subagentThreadIdPath = manifest.capture.subagentThreadIdPath;
  if (manifest.capture?.subagentLabelPath) entry.subagentLabelPath = manifest.capture.subagentLabelPath;
  if (manifest.capture?.promptsFromTranscript === true) entry.promptsFromTranscript = true;
  if (manifest.capture?.compactionStart) entry.compactionStart = manifest.capture.compactionStart;
  if (manifest.settingsFolder) {
    entry.settingsFolder = {
      path: manifest.settingsFolder.path,
      variable: manifest.settingsFolder.variable,
      ...(manifest.settingsFolder.exclusive ? { exclusive: true } : {}),
      ...(manifest.settingsFolder.carries ? { carries: manifest.settingsFolder.carries } : {}),
    };
  }
  const planWriteTools = (manifest.capabilities?.pathBearingTools ?? [])
    .filter((tool) => tool.mutates && (!('extract' in tool) || tool.extract !== 'shell-arg'))
    .map((tool) => ('extract' in tool && tool.extract === 'patch'
      ? { tool: tool.tool, pathField: tool.pathField, extract: 'patch' as const }
      : { tool: tool.tool, pathField: tool.pathField }));
  if (planWriteTools.length > 0) entry.planWriteTools = planWriteTools;
  return entry;
}

/** The one harness whose hooks `any_agent` rules also apply to (`capture.anyAgentRules`): none, or two, is a generator error. */
function anyAgentRulesHarness(manifests: readonly SymbiontManifest[]): string {
  const named = manifests.filter((m) => m.capture?.anyAgentRules === true).map((m) => m.name);
  if (named.length !== 1) throw new Error(`exactly one manifest declares capture.anyAgentRules; found ${named.length} (${named.join(', ')})`);
  return named[0]!;
}

/** The manifests that declare a `runner:` block, in the order a worker ranks them; two sharing a rank is a generator error. */
function runnerManifests(manifests: readonly SymbiontManifest[]): SymbiontManifest[] {
  const runners = manifests.filter((m) => m.runner !== undefined).sort((a, b) => a.runner!.order - b.runner!.order);
  const orders = runners.map((m) => m.runner!.order);
  if (new Set(orders).size !== orders.length) throw new Error(`two manifests share a runner.order: ${orders.join(', ')}`);
  return runners;
}

/** How a worker runs each harness (`runner.worker`), in rank order, typed by the worker's own harness types. */
function renderWorkerHarnesses(manifests: readonly SymbiontManifest[]): string {
  const facts = runnerManifests(manifests).map((m) => {
    const { login, ...worker } = m.runner!.worker;
    return { id: m.name, name: m.displayName, ...worker, credential: login };
  });
  return `// AUTO-GENERATED by scripts/gen-hook-config.ts — DO NOT EDIT.
import type { HarnessFacts } from './harnesses.js';

/** How a worker runs each harness, in the order it ranks them, as each manifest's \`runner.worker\` declares it. */
export const HARNESS_FACTS: readonly HarnessFacts[] = ${JSON.stringify(facts, null, 2)};
`;
}

/**
 * Each harness's `runner:` block, in the order a worker ranks them, as myco-shared reads it: the name a person reads,
 * how it is held to a run's grant, the credential (a slot of the harness's own named after it), the tier profile and the step
 * that signs it in on a runner.
 */
function renderRunnerHarnesses(manifests: readonly SymbiontManifest[]): string {
  const runners = runnerManifests(manifests);
  const harnesses = runners.map((m) => {
    const { ownSlotLabel: _label, ...credential } = m.runner!.credential;
    return { id: m.name, name: m.displayName, offered: m.runner!.offered, asking: m.runner!.asking, credential: { ...credential, slot: credential.slot === 'own' ? m.name : credential.slot }, profile: m.runner!.profile, diagnostics: m.runner!.diagnostics, signInHint: m.runner!.worker.signInHint };
  });
  const ownSlots = runners.filter((m) => m.runner!.offered && m.runner!.credential.slot === 'own').map((m) => ({ name: m.name, label: m.runner!.credential.ownSlotLabel! }));
  return `// AUTO-GENERATED by scripts/gen-hook-config.ts — DO NOT EDIT.

/** Each harness a worker runs, in the order a worker ranks them, as its manifest's \`runner:\` block declares it. */
export const RUNNER_HARNESSES = ${JSON.stringify(harnesses, null, 2)} as const;

/** The Deployment secret slots an offered harness's manifest declares as its own (\`runner.credential.slot: own\`), named after it. */
export const RUNNER_OWN_SLOTS = ${JSON.stringify(ownSlots, null, 2)} as const;
`;
}

/**
 * What a step of each harness did, in a reader's words, keyed by what its step log names the call by (the tool's name,
 * or the protocol's kind of call), from each manifest's step rules that carry `words`. The dashboard reads it for a step
 * its kind and target do not describe.
 */
function renderStepWords(manifests: readonly SymbiontManifest[]): string {
  const words = Object.fromEntries(runnerManifests(manifests).map((m) => [m.name, Object.fromEntries(
    m.runner!.worker.steps.flatMap((rule) => (rule.words === undefined ? [] : [[rule.tool ?? rule.category, rule.words]])).filter(([key]) => key !== undefined),
  )]));
  return `// AUTO-GENERATED by scripts/gen-hook-config.ts — DO NOT EDIT.

/** What a step of each harness did, in a reader's words, by the tool or kind of call its step log names it by. */
export const STEP_WORDS: Readonly<Record<string, Readonly<Record<string, string>>>> = ${JSON.stringify(words, null, 2)};
`;
}

export interface HookConfigSources {
  /** Contents of src/hooks/hook-config.generated.ts. */
  hookConfig: string;
  /** Contents of src/symbionts/manifests.generated.ts. */
  bundledManifests: string;
  captureRules: string;
  /** Contents of myco-shared's resume-commands.generated.ts: each agent's resume command, for the Deployment. */
  resumeCommands: string;
  /** Contents of src/cli/launch-preamble.generated.ts: what the launch preamble reads before anything else. */
  preamble: string;
  /** Contents of myco-shared's any-agent-rules.generated.ts: the harness `any_agent` rules also apply to. */
  anyAgentRules: string;
  /** Contents of myco-shared's runner-harnesses.generated.ts: each harness's `runner:` block, for the Deployment and the worker. */
  runnerHarnesses: string;
  /** Contents of src/runner/harnesses.generated.ts: how a worker runs each harness (`runner.worker`). */
  workerHarnesses: string;
  /** Contents of myco-shared's runner-step-words.generated.ts: what a step of each harness did, in a reader's words. */
  stepWords: string;
  symbiontCount: number;
}

/** Render both generated sources from the manifests and hook templates on disk. */
export function renderHookConfigSources(): HookConfigSources {
  const manifests = loadManifestsSorted();
  const hosts = fs.readdirSync(HOSTS_DIR).filter((file) => file.endsWith('.yaml')).sort().map((file) =>
    HookHostManifestSchema.parse(YAML.parse(fs.readFileSync(path.join(HOSTS_DIR, file), 'utf-8'))));

  const entries: Record<string, HookConfigEntry> = {};
  for (const manifest of manifests) {
    entries[manifest.name] = hookConfigEntryFor(manifest);
  }

  const sections = ['capabilities', 'hookFields'] as const;
  const defaults = Object.fromEntries(sections.map(section => {
    const records = Object.values(entries).map(entry => entry[section] as Record<string, unknown>);
    return [section, Object.fromEntries(Object.keys(records[0]!).flatMap(key => {
      const values = records.map(record => record[key]);
      if (values.some(value => value === undefined)) return [];
      const scalars = values.filter((value): value is string | boolean => typeof value === 'string' || typeof value === 'boolean');
      if (scalars.length === 0) return [];
      const counts = scalars.reduce((held, value) => held.set(value, (held.get(value) ?? 0) + 1), new Map<string | boolean, number>());
      return [[key, [...counts].sort((a, b) => b[1] - a[1])[0]![0]]];
    }))];
  }));
  const repeated = new Map<string, { key: string; value: unknown; count: number; name: string }>();
  for (const entry of Object.values(entries)) for (const [key, value] of Object.entries(entry)) {
    if (sections.includes(key as typeof sections[number]) || key === 'hookEvents' || value === null || typeof value !== 'object') continue;
    const json = JSON.stringify(value);
    if (json.length < SHARED_HOOK_PART_MIN_CHARS) continue;
    const id = key + ':' + json;
    const held = repeated.get(id);
    if (held !== undefined) held.count++;
    else repeated.set(id, { key, value, count: 1, name: `hookPart${repeated.size}` });
  }
  const parts = new Map([...repeated].filter(([, part]) => part.count > 1));
  const factories = [...parts.values()].map(part => `const ${part.name} = (): HookConfigEntry[${JSON.stringify(part.key)}] => (${JSON.stringify(part.value, null, 2)});`).join('\n');
  const body = '{\n' + Object.entries(entries).map(([name, entry]) => {
    const fields = Object.entries(entry).map(([key, value]) => {
      const shared = defaults[key];
      const events = key === 'hookEvents' ? '{' + Object.entries(value as Record<string, HookEventEntry>).map(([name, event]) =>
        `${JSON.stringify(name)}: hookEvent(${JSON.stringify(event.hook)}${event.timeout === undefined ? '' : ', ' + event.timeout})`).join(', ') + '}' : undefined;
      const rules = key === 'captureRules' ? `withCaptureRules(${JSON.stringify((value as CaptureRule[]).map(rule => Object.fromEntries(Object.entries(rule).filter(([field, value]) => !((field === 'event' && value === 'user_prompt') || (field === 'scope' && value === 'this_agent') || (field === 'trim' && value === true) || (field === 'action' && value === 'classify'))))), null, 2)})` : undefined;
      const part = parts.get(key + ':' + JSON.stringify(value));
      const rendered = part !== undefined ? `${part.name}()` : events ?? rules ?? (shared === undefined ? JSON.stringify(value, null, 2)
        : `withHook${key === 'capabilities' ? 'Capabilities' : 'Fields'}(${JSON.stringify(Object.fromEntries(
          Object.entries(value).filter(([field, held]) => held !== shared[field]),
        ), null, 2)})`);
      return `    ${JSON.stringify(key)}: ${rendered.replace(/\n/g, '\n    ')}`;
    });
    return `  ${JSON.stringify(name)}: {\n${fields.join(',\n')}\n  }`;
  }).join(',\n') + '\n}';
  const hookConfig = `// AUTO-GENERATED by scripts/gen-hook-config.ts — DO NOT EDIT.
// Run \`npm run codegen\` (or \`npx tsx packages/myco/scripts/gen-hook-config.ts\`) to regenerate.
//
// This file bakes the hook-relevant subset of every symbiont manifest into
// a typed const so hooks don't pay for YAML I/O + Zod parsing on every
// short-lived hook process. Keep it checked into git so tests don't need
// a build step. tests/meta/hook-config-generated-fresh.test.ts fails when
// this file drifts from the manifests or hook templates.

import type { PromptIdentityDeclaration } from '@goondocks/myco-shared/prompt-identity';
import type {
  CapturePrompts,
  CaptureRule,
  HookHostManifest,
  SymbiontManifest,
  SymbiontRegistration,
  TranscriptDiscovery,
} from '../symbionts/manifest-schema.js';

/** One harness event: the Myco hook its template wires and the declared timeout (seconds). */
export interface HookEventEntry {
  hook: string;
  timeout?: number;
}

/** The capability flags hook responses are gated on. */
export interface HookCapabilities {
  preToolUseInjection: boolean;
  sessionStartInjection: boolean;
  sessionStartOnce: boolean;
  subagentStartInjection: boolean;
  postToolUseInjection: boolean;
  promptRecallToolDelivery: boolean;
  promptSubmitInjection: boolean;
  /** Which side writes this symbiont's turn rows; see the manifest schema. */
  turnRowSource: 'hook' | 'transcript';
  subagentRowSource?: 'hook' | 'transcript';
  /** What the transcript carries, as the Deployment's parser declares it; see the manifest schema. */
  transcriptFidelity: 'full' | 'no_tool_results';
}

export interface HookConfigEntry {
  pluginRootEnvVar: string;
  configDir: string;
  hookFields: SymbiontManifest['hookFields'];
  /** Keyed by the harness's own event name (e.g. \`Stop\`, \`post_cascade_response\`). */
  hookEvents: Record<string, HookEventEntry>;
  planDirs: string[];
  planTags: string[];
  capabilities: HookCapabilities;
  transcriptDiscovery?: TranscriptDiscovery;
  /** Glob, relative to the session transcript's directory, of the subagent transcripts a session writes beside it. */
  subagentTranscripts?: string;
  /** Each step replaces the transcript file whole and may change its last line; see the manifest schema. */
  transcriptWrites?: 'rewritten';
  hookResponse?: NonNullable<SymbiontRegistration['hookResponse']>;
  mcpReconnectNotice?: string;
  capturePrompts?: CapturePrompts;
  captureRules?: CaptureRule[];
  /** Tags of system-notification envelopes this harness declares. A prompt that is only one is not injected. */
  notificationEnvelopes?: string[];
  subagentParentPath?: string;
  subagentThreadIdPath?: string;
  subagentLabelPath?: string;
  /** Prompts are read from the transcript by the member helper; the harness has no prompt hook. */
  promptsFromTranscript?: boolean;
  /** A session start whose payload \`field\` equals \`equals\` continues one compacted. */
  compactionStart?: { field: string; equals: string };
  /** The settings folder declaration this harness uses to move manifest home paths. */
  settingsFolder?: { path: string; variable: string; exclusive?: boolean; carries?: Record<string, string> };
  /** Mutating file-path tools declared by this harness's manifest, excluding shell-arg extractors. */
  planWriteTools?: ReadonlyArray<{ tool: string; pathField: string; extract?: 'patch' }>;
  /** How this symbiont's prompts are named; see the manifest schema's \`promptIdentity\`. */
  promptIdentity: PromptIdentityDeclaration;
}

${factories}

const capabilityDefaults: HookCapabilities = ${JSON.stringify(defaults.capabilities, null, 2)};
const fieldDefaults = ${JSON.stringify(defaults.hookFields, null, 2)} satisfies Partial<HookConfigEntry['hookFields']>;
type HookFieldOverrides = Omit<HookConfigEntry['hookFields'], keyof typeof fieldDefaults> & Partial<HookConfigEntry['hookFields']>;
const withHookCapabilities = (overrides: Partial<HookCapabilities>): HookCapabilities => ({ ...capabilityDefaults, ...overrides });
const withHookFields = (overrides: HookFieldOverrides): HookConfigEntry['hookFields'] => ({ ...fieldDefaults, ...overrides });
type RuleOverrides = Omit<CaptureRule, 'event' | 'scope' | 'trim' | 'action'> & Partial<Pick<CaptureRule, 'event' | 'scope' | 'trim' | 'action'>>;
const withCaptureRules = (rules: RuleOverrides[]): CaptureRule[] => rules.map(rule => ({ event: 'user_prompt', scope: 'this_agent', trim: true, action: 'classify', ...rule }));
const hookEvent = (hook: string, timeout?: number): HookEventEntry => timeout === undefined ? { hook } : { hook, timeout };

export const HOOK_CONFIG: Readonly<Record<string, HookConfigEntry>> = ${body} as const;

/** Hosts that can launch a hook for a different harness through compatibility settings. */
export const HOOK_HOSTS: readonly HookHostManifest[] = ${JSON.stringify(hosts, null, 2)} as const;
`;

  // Also emit the full parsed manifests so `loadManifests()` can fall back to
  // the bundled data when the filesystem layout is absent (compiled Bun binary:
  // manifest YAML files are inside the /$bunfs/ virtual FS and fs.readdirSync
  // can't enumerate them).
  const bundledManifests = `// AUTO-GENERATED by scripts/gen-hook-config.ts — DO NOT EDIT.
// Run \`npm run codegen\` to regenerate.
//
// Member symbiont manifests bundled for the compiled binary path.
// loadManifests() in symbionts/detect.ts prefers the filesystem candidates
// (source/dist layouts) when they're populated and falls back to this array
// for the compiled-Bun case where manifest YAMLs aren't enumerable on disk.
// A manifest's \`runner:\` block is read from the runner-harnesses and worker
// harnesses files generated beside this one, so it is not repeated here.

import type { SymbiontManifest } from './manifest-schema.js';

export const BUNDLED_MANIFESTS: readonly SymbiontManifest[] = ${JSON.stringify(manifests.map(manifest => ({ ...manifest, runner: undefined, capture: manifest.capture === undefined ? undefined : { ...manifest.capture, transcriptEvidence: undefined, scriptTools: undefined, completedTools: undefined } })), null, 2)} as const;
`;

  const captureRules = `// AUTO-GENERATED by scripts/gen-hook-config.ts — DO NOT EDIT.
import type { CaptureRuleBundle } from './capture-rules.js';

export const CAPTURE_RULE_BUNDLES: readonly CaptureRuleBundle[] = ${JSON.stringify(manifests.map((m) => ({ name: m.name, subagentTranscripts: m.capture?.subagentTranscripts, rules: m.capture?.rules ?? [], transcriptEvidence: m.capture?.transcriptEvidence, scriptTools: m.capture?.scriptTools, completedTools: m.capture?.completedTools, planTags: m.capture?.planTags ?? [], fileTools: (m.capabilities?.pathBearingTools ?? []).filter(tool => !('extract' in tool) || tool.extract !== 'shell-arg').map(tool => ({ tool: tool.tool, pathField: tool.pathField, mutates: tool.mutates, ...('extract' in tool && tool.extract === 'patch' ? { extract: 'patch' as const } : {}) })), displayEnvelopeTags: m.capture?.displayEnvelopeTags ?? [], ...(m.capture?.notificationEnvelopes !== undefined && m.capture.notificationEnvelopes.length > 0 ? { notificationEnvelopes: m.capture.notificationEnvelopes } : {}), ...(m.capture?.notificationNotices === undefined ? {} : { notificationNotices: m.capture.notificationNotices }), transcriptTimestamps: m.capture?.transcriptTimestamps ?? 'recorded', promptIdentity: promptIdentityFor(m), ...(m.recordIdentity === undefined ? {} : { recordIdentity: m.recordIdentity }), ...(m.toolResult === undefined ? {} : { toolResult: m.toolResult }) })), null, 2)} as const;
`;
  const anyAgentRules = `// AUTO-GENERATED by scripts/gen-hook-config.ts — DO NOT EDIT.

/**
 * The harness whose hooks a rule scoped \`any_agent\` applies to, as well as its own harness's: the one manifest that
 * declares \`capture.anyAgentRules\`.
 */
export const ANY_AGENT_RULES_HARNESS = ${JSON.stringify(anyAgentRulesHarness(manifests))};
`;
  const resumeCommands = `// AUTO-GENERATED by scripts/gen-hook-config.ts — DO NOT EDIT.

/** Each agent's resume command, from its symbiont manifest, keyed by the agent's name; \`{sessionId}\` stands for the session. An agent whose manifest names none is absent. */
export const RESUME_COMMANDS: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries(manifests.filter((m) => m.resumeCommand !== undefined).map((m) => [m.name, m.resumeCommand])), null, 2)};
`;
  const projectDirs = Object.fromEntries(manifests.filter((m) => m.projectDirEnvVar !== undefined).map((m) => [m.name, m.projectDirEnvVar]));
  const stdinWorkspaces = Object.fromEntries(manifests.filter((m) => m.hookInput !== undefined).map((m) => [m.name, m.hookInput!.workspaceFromStdin]));
  const preamble = `// AUTO-GENERATED by scripts/gen-hook-config.ts — DO NOT EDIT.
// What the launch preamble reads from the manifests before a hook runs, kept apart from the hook config so the
// preamble loads no more than it reads.

/** Each harness's environment variable naming its project directory for a hook (its manifest's \`projectDirEnvVar\`). */
export const PROJECT_DIR_ENV_VARS: Readonly<Record<string, string>> = ${JSON.stringify(projectDirs, null, 2)};

/** Each harness that names its workspace only in the hook payload, and the payload field (\`hookInput.workspaceFromStdin\`). */
export const STDIN_WORKSPACE_FIELDS: Readonly<Record<string, string>> = ${JSON.stringify(stdinWorkspaces, null, 2)};
`;
  const runnerHarnesses = renderRunnerHarnesses(manifests);
  const workerHarnesses = renderWorkerHarnesses(manifests);
  const stepWords = renderStepWords(manifests);
  return { hookConfig, bundledManifests, captureRules, resumeCommands, preamble, anyAgentRules, runnerHarnesses, workerHarnesses, stepWords, symbiontCount: manifests.length };
}

function main(): void {
  const { hookConfig, bundledManifests, captureRules, resumeCommands, preamble, anyAgentRules, runnerHarnesses, workerHarnesses, stepWords, symbiontCount } = renderHookConfigSources();
  fs.writeFileSync(RUNNER_HARNESSES_OUTPUT_PATH, runnerHarnesses);
  fs.writeFileSync(STEP_WORDS_OUTPUT_PATH, stepWords);
  fs.writeFileSync(WORKER_HARNESSES_OUTPUT_PATH, workerHarnesses);
  fs.writeFileSync(PREAMBLE_OUTPUT_PATH, preamble);
  fs.writeFileSync(ANY_AGENT_RULES_OUTPUT_PATH, anyAgentRules);
  fs.writeFileSync(OUTPUT_PATH, hookConfig);
  process.stdout.write(`[gen-hook-config] wrote ${path.relative(PACKAGE_ROOT, OUTPUT_PATH)} (${symbiontCount} symbionts)\n`);
  fs.writeFileSync(FULL_MANIFESTS_OUTPUT_PATH, bundledManifests);
  fs.writeFileSync(CAPTURE_RULES_OUTPUT_PATH, captureRules);
  fs.writeFileSync(RESUME_COMMANDS_OUTPUT_PATH, resumeCommands);
  process.stdout.write(`[gen-hook-config] wrote ${path.relative(PACKAGE_ROOT, FULL_MANIFESTS_OUTPUT_PATH)} (${symbiontCount} manifests)\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
