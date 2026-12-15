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
import type { ToolContext } from './context.js';
import { handleAgent } from './tools/agent.js';
import { handleCortexCanopyMap, handleCortexInstructions, handleCortexProjectsActivity, handleCortexPromptPreview } from './tools/cortex.js';
import { handlePlans, isPlanStatusOnly } from './tools/plans.js';
import { handleSessions } from './tools/sessions.js';
import { handleSkills } from './tools/skills.js';
import { handleSpores } from './tools/spores.js';
import { searchToolOperation } from './tools/search.js';
import { handleOutcomes } from './tools/outcomes.js';
import type { ToolInput } from './validate.js';
import type { AuthorizationDeclaration, Action, ResourceKind, SubjectKind } from '../auth/authorization.js';

export type ToolHandler = (input: ToolInput, ctx: ToolContext) => Promise<unknown>;
export type RegistryEntry = ({ handler: ToolHandler; textFields?: readonly string[] } | { notServed: string }) & { authorization: AuthorizationDeclaration };

interface ToolEntry {
  /** The op a call without one runs; null for a tool with no op concept. */
  defaultOp: string | null;
  ops: Record<string, RegistryEntry>;
}

export { NO_OP };

export function toolPolicy(resource: ResourceKind, action: AuthorizationDeclaration['action'], subjects: readonly SubjectKind[] = ['member', 'grant', 'run']): AuthorizationDeclaration {
  return { subjects, transport: 'mcp', resource, resolver: resource === 'run' ? 'run' : resource === 'protocol' ? 'protocol' : 'project', action };
}

const served = (handler: ToolHandler, resource: ResourceKind, action: AuthorizationDeclaration['action'] = 'read', subjects?: readonly SubjectKind[]): RegistryEntry =>
  ({ handler, authorization: toolPolicy(resource, action, subjects) });

const planSaveAction: AuthorizationDeclaration['action'] = {
  actions: ['status', 'capture'],
  resolve: (input): Action => isPlanStatusOnly(input) ? 'status' : 'capture',
};
/** The catalogue's unserved ops for one tool, as registry entries; the issue it names rides the answer. */
const notServed = (tool: ServedTool): Record<string, RegistryEntry> =>
  Object.fromEntries(Object.entries(UNSERVED_OPS[tool] ?? {}).map(([op, by]) => [op, { notServed: by, authorization: toolPolicy('protocol', 'never', ['member']) }]));

export const TOOL_REGISTRY: Record<ServedTool, ToolEntry> = {
  myco_search: { defaultOp: null, ops: { [NO_OP]: served(searchToolOperation, 'processed') } },
  myco_cortex: {
    defaultOp: 'instructions',
    ops: {
      instructions: served(handleCortexInstructions, 'processed', 'read', ['member', 'grant']),
      canopy_map: served(handleCortexCanopyMap, 'processed', 'read', ['member']),
      prompt_preview: served(handleCortexPromptPreview, 'processed', 'read', ['member']),
      projects_activity: { handler: handleCortexProjectsActivity, authorization: { ...toolPolicy('directory', 'read', ['member']), resolver: 'deployment' } },
      ...notServed('myco_cortex'),
    },
  },
  myco_plans: {
    defaultOp: 'list',
    ops: { list: served(handlePlans, 'plan', 'read', ['member', 'grant']), get: served(handlePlans, 'plan', 'read', ['member', 'grant']), save: served(handlePlans, 'plan', planSaveAction, ['member']), ...notServed('myco_plans') },
  },
  myco_sessions: { defaultOp: 'list', ops: { list: served(handleSessions, 'processed', 'read', ['member', 'grant']), get: served(handleSessions, 'processed', 'read', ['member', 'grant']) } },
  myco_skills: { defaultOp: 'list', ops: { list: served(handleSkills, 'processed', 'read', ['member', 'grant']), get: served(handleSkills, 'processed', 'read', ['member', 'grant']) } },
  myco_spores: {
    defaultOp: 'list',
    ops: {
      list: served(handleSpores, 'spore'), get: served(handleSpores, 'spore'), save: served(handleSpores, 'spore', 'edit'),
      supersede: served(handleSpores, 'spore', 'edit'), consolidate: served(handleSpores, 'spore', 'edit', ['member', 'run']), obsolete: served(handleSpores, 'spore', 'edit', ['member', 'run']),
    },
  },
  myco_outcomes: { defaultOp: 'list', ops: { list: served(handleOutcomes, 'processed', 'read', ['member']), report: served(handleOutcomes, 'processed', 'capture', ['member']) } },
  myco_agent: { defaultOp: 'runs', ops: { runs: served(handleAgent, 'processed', 'read', ['member']), run: served(handleAgent, 'processed', 'read', ['member']) } },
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
