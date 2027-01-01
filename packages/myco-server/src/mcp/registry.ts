import { serverUpdateContract } from '@goondocks/myco-shared/server-update';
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
import type { ObjectSchema } from '@goondocks/myco-shared/contract';
import { pluginsContract } from '@goondocks/myco-shared/activity/plugins-contract';
import { agentsListContract } from '@goondocks/myco-shared/agents-list-contract';
import { signalsContract } from '@goondocks/myco-shared/signals-contract';
import { decisionContract, savedDecisionsContract } from '@goondocks/myco-shared/decision-contract';
import { storageContract } from '@goondocks/myco-shared/storage-contract';
import { NO_OP, UNSERVED_OPS, type ServedTool } from '../core/tool-catalogue.js';
import { administratorTool, signalsTool, projectChange, projectsTool, projectTool, type ToolOperation } from '../auth/operation-handler.js';
import type { ToolChangeName } from '../core/tool-changes.js';
import { handleAgent } from './tools/agent.js';
import { handleCortexCanopyMap, handleCortexInstructions, handleCortexPromptPreview, projectsActivity } from './tools/cortex.js';
import { handlePlans, handlePlanReceive, handlePlanSave, isPlanStatusOnly } from './tools/plans.js';
import { handleSessions } from './tools/sessions.js';
import { handleSkills } from './tools/skills.js';
import { sporeEraseTool } from './tools/spore-erase.js';
import { handleSporeChange, handleSpores } from './tools/spores.js';
import { searchToolOperation } from './tools/search.js';
import { retrievalCheckNowTool, retrievalCheckTool, retrievalQuestionAddTool, retrievalQuestionRemoveTool } from './tools/search-check.js';
import { handleOutcomeReport, handleOutcomes } from './tools/outcomes.js';
import type { ToolInput } from './validate.js';
import type { AuthorizationDeclaration, Action, ResourceKind, SubjectKind } from '../auth/authorization.js';

type PolicyAction = AuthorizationDeclaration['action'];
type WriteAction = Exclude<PolicyAction, 'read'>;
type Policy<A extends PolicyAction> = AuthorizationDeclaration & { transport: 'mcp'; action: A };
export type RegistryEntry =
  | { handler: ToolOperation; authorization: Policy<PolicyAction>; textFields?: readonly string[] }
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

/** An operation with the declaration it is decided by. */
export const operated = (handler: ToolOperation): RegistryEntry => ({ handler, authorization: handler.declaration, textFields: handler.textFields });

/** A read of the one Project its call is decided for. */
const reads = (read: Parameters<typeof projectTool>[1], subjects?: readonly SubjectKind[], resource: ResourceKind = 'processed'): RegistryEntry =>
  operated(projectTool(toolPolicy({ kind: 'argumentThenHeader' }, resource, 'read', subjects), read));
/** A change to the one Project its call is decided for, and the fields it masks before its handler reads them. */
const change = <const N extends ToolChangeName>(name: N, handler: Parameters<typeof projectChange<N>>[3], resource: ResourceKind, action: WriteAction,
  textFields: readonly string[], subjects?: readonly SubjectKind[]): RegistryEntry =>
  operated(projectChange(name, toolPolicy({ kind: 'argumentThenHeader' }, resource, action, subjects), textFields, handler));
/** A named summary of the Deployment, for an administrator whose call names a Project. */
const summary = (name: Parameters<typeof administratorTool>[0], { options, answer }: { options: ObjectSchema; answer: ObjectSchema }): RegistryEntry =>
  operated(administratorTool(name, toolPolicy({ kind: 'server', selector: 'requireTenancy' }, 'settings', 'admin.read', ['member']), { inputSchema: options, answerSchema: answer }));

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
      retrieval_check: reads(retrievalCheckTool, ['member']),
      projects_activity: operated(projectsTool(toolPolicy({ kind: 'set', selector: 'mine' }, 'directory', 'read', ['member']), projectsActivity)),
      server_update: summary('serverUpdate', serverUpdateContract),
      storage: summary('storage', storageContract),
      agents: summary('agents', agentsListContract),
      plugins: summary('plugins', pluginsContract),
      signals: operated(signalsTool(toolPolicy({ kind: 'server', selector: 'requireTenancy' }, 'settings', 'read', ['member']), { inputSchema: signalsContract.options, answerSchema: signalsContract.answer })),
      decision_models: summary('decisionState', decisionContract),
      decisions: summary('decisions', { options: decisionContract.options, answer: savedDecisionsContract }),
      ...notServed('myco_cortex'),
    },
  },
  myco_plans: {
    defaultOp: 'list',
    ops: { list: reads(handlePlans, ['member', 'grant'], 'plan'), get: reads(handlePlans, ['member', 'grant'], 'plan'), save: change('savePlan', handlePlanSave, 'plan', planSaveAction, ['content', 'title', 'tags', 'source_path'], ['member']),
      receive: change('receivePlan', handlePlanReceive, 'plan', 'capture', [], ['member']), ...notServed('myco_plans') },
  },
  myco_sessions: { defaultOp: 'list', ops: { list: reads(handleSessions, ['member', 'grant']), get: reads(handleSessions, ['member', 'grant']) } },
  myco_skills: { defaultOp: 'list', ops: { list: reads(handleSkills, ['member', 'grant']), get: reads(handleSkills, ['member', 'grant']) } },
  myco_spores: {
    defaultOp: 'list',
    ops: {
      list: reads(handleSpores, undefined, 'spore'), get: reads(handleSpores, undefined, 'spore'), save: change('saveSpore', handleSporeChange, 'spore', 'edit', ['content', 'type', 'observation_type', 'agent_line', 'tags', 'provenance_ref']),
      supersede: change('supersedeSpore', handleSporeChange, 'spore', 'edit', ['reason']),
      consolidate: change('consolidateSpores', handleSporeChange, 'spore', 'edit', ['consolidated_content', 'type', 'observation_type', 'agent_line', 'tags', 'reason'], ['member', 'run']),
      obsolete: change('obsoleteSpore', handleSporeChange, 'spore', 'edit', ['reason'], ['member', 'run']),
      erase: change('eraseSpore', sporeEraseTool, 'spore', 'erase', [], ['member']),
      retrieval_check_now: change('requestSearchCheck', retrievalCheckNowTool, 'spore', 'edit', [], ['member']),
      retrieval_question_add: change('addSearchQuestion', retrievalQuestionAddTool, 'spore', 'edit', ['question', 'answer_section'], ['member']),
      retrieval_question_remove: change('removeSearchQuestion', retrievalQuestionRemoveTool, 'spore', 'edit', [], ['member']),
    },
  },
  myco_outcomes: { defaultOp: 'list', ops: { list: reads(handleOutcomes, ['member']), report: change('reportOutcome', handleOutcomeReport, 'processed', 'capture', ['artifact_id', 'url'], ['member']) } },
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
