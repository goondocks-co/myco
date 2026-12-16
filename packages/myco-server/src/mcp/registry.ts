/**
 * Every (tool, op) the Deployment answers, and every one it names as not yet
 * served. Keyed by `SERVED_TOOLS`, and held complete against each tool's op
 * enum by `tests/myco-server/tool-parity.test.ts`: an op can be served or
 * named, never absent.
 *
 * The handlers are here; the ops with no handler come from `UNSERVED_OPS` in
 * the catalogue, which names the issue that delivers each one, or `never` for an
 * op a Deployment does not offer. The tool answers those as a `not_served`
 * error, so a caller sees what is missing rather than an empty result. One list
 * of them serves this registry and the Cortex payload alike.
 */
import { NO_OP, SERVED_TOOLS, UNSERVED_OPS, type ServedTool } from '../core/tool-catalogue.js';
import { administratorTool, projectsTool, projectTool, type ToolOperation } from '../auth/operation-handler.js';
import type { ToolContext } from './context.js';
import { handleAgent } from './tools/agent.js';
import { handleCortexCanopyMap, handleCortexInstructions, handleCortexPromptPreview, projectsActivity, storageToolOperation } from './tools/cortex.js';
import { decisionStateTool } from './tools/decision.js';
import { handlePlans, isPlanStatusOnly } from './tools/plans.js';
import { handleSessions } from './tools/sessions.js';
import { handleSkills } from './tools/skills.js';
import { sporeEraseTool } from './tools/spore-erase.js';
import { handleSpores } from './tools/spores.js';
import { searchToolOperation } from './tools/search.js';
import { handleOutcomes } from './tools/outcomes.js';
import type { ToolInput } from './validate.js';
import type { AuthorizationDeclaration, Action, ResourceKind, SubjectKind } from '../auth/authorization.js';

export type ToolHandler = (input: ToolInput, ctx: ToolContext) => Promise<unknown>;
type PolicyAction = AuthorizationDeclaration['action'];
type WriteAction = Exclude<PolicyAction, 'read'>;
type Policy<A extends PolicyAction> = AuthorizationDeclaration & { transport: 'mcp'; action: A };
export type RegistryEntry =
  | { handler: ToolOperation; authorization: Policy<'read' | 'admin.read'>; textFields?: never }
  | { handler: ToolHandler; authorization: Policy<'read'>; textFields?: readonly string[] }
  | { handler: ToolHandler; authorization: Policy<WriteAction>; textFields: readonly string[] }
  | { notServed: string; authorization: Policy<'never'> };

interface ToolEntry {
  /** The op a call without one runs; null for a tool with no op concept. */
  defaultOp: string | null;
  ops: Record<string, RegistryEntry>;
}

export { NO_OP };

type ToolSource = Extract<AuthorizationDeclaration['source'], { kind: 'argumentThenHeader' | 'heldRun' | 'server' | 'set' }> | { kind: 'none' };
export function toolPolicy<const S extends ToolSource, R extends ResourceKind, const A extends PolicyAction,
  const K extends readonly SubjectKind[] = readonly ['member', 'grant', 'run']>(
  source: S, resource: R, action: A, subjects?: K) {
  return { source, subjects: (subjects ?? ['member', 'grant', 'run']) as K, transport: 'mcp', resource, resolver: source.kind === 'heldRun' ? 'run' : source.kind === 'none' ? 'protocol' : source.kind === 'argumentThenHeader' ? 'project' : 'deployment', action } as const;
}

const served = (handler: ToolHandler, resource: ResourceKind, action: 'read' = 'read', subjects?: readonly SubjectKind[]): RegistryEntry =>
  ({ handler, authorization: toolPolicy({ kind: 'argumentThenHeader' }, resource, action, subjects) });

const write = (handler: ToolHandler, resource: ResourceKind, action: WriteAction, textFields: readonly string[], subjects?: readonly SubjectKind[]): RegistryEntry =>
  ({ handler, authorization: toolPolicy({ kind: 'argumentThenHeader' }, resource, action, subjects), textFields });

/** An operation bound to the declaration it is decided by, in place of a handler that takes the call's context. */
const operated = (handler: ToolOperation): RegistryEntry => ({ handler, authorization: handler.declaration });

/** A read of the one Project its call is decided for. */
const reads = (read: Parameters<typeof projectTool>[1], subjects?: readonly SubjectKind[]): RegistryEntry =>
  operated(projectTool(toolPolicy({ kind: 'argumentThenHeader' }, 'processed', 'read', subjects), read));
/** A summary of the Deployment, for an administrator whose call names a Project. */
const summary = (read: Parameters<typeof administratorTool>[1]): RegistryEntry =>
  operated(administratorTool(toolPolicy({ kind: 'server', selector: 'requireTenancy' }, 'settings', 'admin.read', ['member']), read));

const planSaveAction: AuthorizationDeclaration['action'] = {
  actions: ['status', 'capture'],
  resolve: (input): Action => isPlanStatusOnly(input) ? 'status' : 'capture',
};
/** The catalogue's unserved ops for one tool, as registry entries; the issue it names rides the answer. */
const notServed = (tool: ServedTool): Record<string, RegistryEntry> =>
  Object.fromEntries(Object.entries(UNSERVED_OPS[tool] ?? {}).map(([op, by]) => [op, { notServed: by, authorization: toolPolicy({ kind: 'none' }, 'protocol', 'never', ['member']) }]));

export const TOOL_REGISTRY: Record<ServedTool, ToolEntry> = {
  myco_search: { defaultOp: null, ops: { [NO_OP]: reads(searchToolOperation) } },
  myco_cortex: {
    defaultOp: 'instructions',
    ops: {
      instructions: reads(handleCortexInstructions, ['member', 'grant']),
      canopy_map: reads(handleCortexCanopyMap, ['member']),
      prompt_preview: reads(handleCortexPromptPreview, ['member']),
      projects_activity: operated(projectsTool(toolPolicy({ kind: 'set', selector: 'mine' }, 'directory', 'read', ['member']), projectsActivity)),
      storage: summary(storageToolOperation),
      decision_models: summary(decisionStateTool),
      ...notServed('myco_cortex'),
    },
  },
  myco_plans: {
    defaultOp: 'list',
    ops: { list: served(handlePlans, 'plan', 'read', ['member', 'grant']), get: served(handlePlans, 'plan', 'read', ['member', 'grant']), save: write(handlePlans, 'plan', planSaveAction, ['content', 'title', 'tags', 'source_path'], ['member']), ...notServed('myco_plans') },
  },
  myco_sessions: { defaultOp: 'list', ops: { list: reads(handleSessions, ['member', 'grant']), get: reads(handleSessions, ['member', 'grant']) } },
  myco_skills: { defaultOp: 'list', ops: { list: reads(handleSkills, ['member', 'grant']), get: reads(handleSkills, ['member', 'grant']) } },
  myco_spores: {
    defaultOp: 'list',
    ops: {
      list: served(handleSpores, 'spore'), get: served(handleSpores, 'spore'), save: write(handleSpores, 'spore', 'edit', ['content', 'type', 'observation_type', 'agent_line', 'tags', 'provenance_ref']),
      supersede: write(handleSpores, 'spore', 'edit', ['reason']),
      consolidate: write(handleSpores, 'spore', 'edit', ['consolidated_content', 'type', 'observation_type', 'agent_line', 'tags', 'reason'], ['member', 'run']),
      obsolete: write(handleSpores, 'spore', 'edit', ['reason'], ['member', 'run']),
      erase: write(sporeEraseTool, 'spore', 'erase', [], ['member']),
    },
  },
  myco_outcomes: { defaultOp: 'list', ops: { list: served(handleOutcomes, 'processed', 'read', ['member']), report: write(handleOutcomes, 'processed', 'capture', ['artifact_id', 'url'], ['member']) } },
  myco_agent: { defaultOp: 'runs', ops: { runs: reads(handleAgent, ['member']), run: reads(handleAgent, ['member']) } },
};

/** The op a call resolves to: the argument when given, else the tool's default; `NO_OP` for a tool without one. */
export function opOf(tool: ServedTool, input: ToolInput): string {
  const entry = TOOL_REGISTRY[tool];
  if (entry.defaultOp === null) return NO_OP;
  return typeof input.op === 'string' ? input.op : entry.defaultOp;
}

/** The registry entry for a call, or undefined when the tool declares no such op. */
export function entryFor(tool: ServedTool, op: string): RegistryEntry | undefined {
  return TOOL_REGISTRY[tool].ops[op];
}
