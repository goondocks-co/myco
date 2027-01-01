/**
 * The external surface: what an External Agent grant may call.
 *
 * An explicit per-(tool, op) allowlist, never a tool-name filter and never a
 * `readOnlyHint` denylist. Six tool names of project-scoped reads, plus one that
 * holds the two spore writes a grant records its findings through — `save` and
 * `supersede`, each attributed to the grant itself (`auth/grants.ts`). `consolidate` and
 * `obsolete` are absent: both move rows a grant did not write. No plan write
 * exists here at all.
 *
 * The reads are the six the member-side surface declares
 * (`packages/myco/src/mcp/external-surface.ts`); the two writes are served
 * here alone, named in `tests/myco-server/tool-parity.test.ts`, which holds the
 * two allowlists equal once those named pairs are added to the member's.
 *
 * A view over the registry: nothing here resolves an op or dispatches a call.
 * Fails closed: a (tool, op) not listed does not exist on this surface.
 */
import { isServedTool, isWriteOp, NO_OP, PROJECT_PIVOT, SPORE_WRITE_TOOL, type AnyTool, type ServedTool } from '../core/tool-catalogue.js';
import { opOf } from './registry.js';
import type { ToolInput } from './validate.js';
import { TOOL_DEFINITIONS, offeringOps, type ToolDefinition } from './definitions.js';

/** The op key of a tool without an op concept; the registry resolves such a tool to the same key. */
const ANY_OP = NO_OP;

export const EXTERNAL_TOOL_ALLOWLIST: Readonly<Record<string, ReadonlySet<string>>> = {
  myco_search: new Set([ANY_OP]),
  myco_cortex: new Set(['instructions']),
  myco_plans: new Set(['list', 'get']),
  myco_sessions: new Set(['list', 'get']),
  myco_skills: new Set(['list', 'get']),
  myco_spores: new Set(['list', 'get', 'save', 'supersede']),
};

/** The tool names the surface advertises. */
export const EXTERNAL_TOOLS: readonly string[] = [...Object.keys(EXTERNAL_TOOL_ALLOWLIST), SPORE_WRITE_TOOL];

/** The registry's tool behind a name the surface advertises. */
export const externalTool = (name: string): string => name === SPORE_WRITE_TOOL ? 'myco_spores' : name;
/** Whether a spore op goes to the tool that writes. */
const sporeWrite = (op: string): boolean => isWriteOp('myco_spores', op);

/** The op an external call resolves to: the tool that writes has no default. */
export const externalOp = (name: string, input: ToolInput): string => name === SPORE_WRITE_TOOL && typeof input.op !== 'string' ? NO_OP : opOf(externalTool(name) as ServedTool, input);

/** True when a grant may call the advertised `name` for `op`. */
export function isExternalOffer(name: string, op: string): boolean {
  const tool = externalTool(name);
  return isServedTool(tool) && isExternalCall(tool, op) && (tool !== 'myco_spores' || sporeWrite(op) === (name === SPORE_WRITE_TOOL));
}

/** The call to make instead, where the surface answers a spore op under its other name. */
export function externalElsewhere(name: string, op: string): string | null {
  if (name === SPORE_WRITE_TOOL && op === NO_OP) return `Nothing was done: name an op, "save" or "supersede", and call ${SPORE_WRITE_TOOL} again.`;
  if (externalTool(name) !== 'myco_spores' || !isExternalCall('myco_spores', op)) return null;
  return `Nothing was done: over an access key, op "${op}" belongs to ${sporeWrite(op) ? SPORE_WRITE_TOOL : 'myco_spores'}. Make the same call there.`;
}

/** True when `(tool, op)` — the op as the registry resolved it — is on the surface. */
export function isExternalCall(tool: ServedTool, op: string): boolean {
  const ops = EXTERNAL_TOOL_ALLOWLIST[tool];
  if (ops === undefined) return false;
  return ops.has(ANY_OP) || ops.has(op);
}

/** What the tenancy argument means on the surface: the grant's own Project, named or not. */
export const EXTERNAL_PROJECT_DESCRIPTION = 'The Project this access key reads and records into. Optional; it may name only that Project.';

/**
 * The definitions a narrowed surface lists: the allowlisted names, each
 * definition as the Deployment serves it to a member with its `op` enum
 * narrowed to the ops the surface answers and the tenancy argument described for a
 * principal bound to one Project. An agent reads the schema before it calls; a
 * schema that offers `save` and refuses it sends the agent into a refusal it
 * could have avoided. The narrowing is presentation: `callTool` judges every
 * call by the allowlist whatever schema the caller read. One narrowing serves
 * the external surface and the run surface (`run-surface.ts`), which passes the
 * run-only definitions beside the catalogued ones. The read-only and destructive
 * hints are narrowed with the ops: a client that calls only read-only tools
 * would otherwise skip a tool whose writes this surface never offered.
 */
export function narrowDefinitions(
  definitions: readonly ToolDefinition[],
  allowlist: Readonly<Record<string, ReadonlySet<string>>>,
  projectIdDescription: string,
): ToolDefinition[] {
  return definitions.filter((definition) => definition.name in allowlist).map((definition) => {
    const ops = allowlist[definition.name];
    const offered = definition.inputSchema.properties.op?.enum?.filter((v): v is string => typeof v === 'string' && ops.has(v));
    const d = ops.has(ANY_OP) || offered === undefined ? definition : offeringOps(definition, offered);
    const properties = { ...d.inputSchema.properties };
    if (properties[PROJECT_PIVOT] !== undefined) properties[PROJECT_PIVOT] = { ...properties[PROJECT_PIVOT], description: projectIdDescription };
    // The hints describe the ops this surface answers: a tool left with reads only says it is read-only.
    const readsOnly = d.annotations !== undefined && ![...ops].some((name) => isWriteOp(d.name as AnyTool, name));
    return { ...d, ...(readsOnly ? { annotations: { ...d.annotations!, readOnlyHint: true, destructiveHint: false } } : {}), inputSchema: { ...d.inputSchema, properties } };
  });
}

const SPORE_READ_DESCRIPTION = 'Read durable knowledge spores: decisions, gotchas, fixes and discoveries, with the reasons behind them. op: "get" returns one in full by id, such as an id myco_search found. op: "list" (default) returns one page, newest first, by status or type, with has_more and the cursor of the next page. To find spores by what they say, call myco_search with type "spore". This tool never writes.';
const SPORE_WRITE_DESCRIPTION = 'Record what you found as a durable spore, signed with this access key\'s name. op: "save" needs type, content and agent_line, and answers near_matches, the closest active spores. A near match with same_lesson true most likely already says the same thing. near_matches_incomplete true says that a search for them failed. op: "supersede" marks old_spore_id as replaced by new_spore_id, and only where this access key saved both and the new one is another, active spore: leave a near match someone else saved as it is. "spore_id not found" means an id is wrong or that spore is not yours. You hold no session, so cite the pull request or commit with provenance_kind and provenance_ref.';

/** The definitions the external surface lists. */
export function externalDefinitions(): ToolDefinition[] {
  const offered = (sporeOps: ReadonlySet<string>) =>
    narrowDefinitions(TOOL_DEFINITIONS, { ...EXTERNAL_TOOL_ALLOWLIST, myco_spores: sporeOps }, EXTERNAL_PROJECT_DESCRIPTION);
  const ops = [...EXTERNAL_TOOL_ALLOWLIST.myco_spores!];
  const writes = offered(new Set(ops.filter(sporeWrite))).filter((d) => d.name === 'myco_spores');
  return [
    ...offered(new Set(ops.filter((op) => !sporeWrite(op)))).map((d) => d.name === 'myco_spores' ? { ...d, description: SPORE_READ_DESCRIPTION } : d),
    ...writes.map((d) => ({
      ...d, name: SPORE_WRITE_TOOL, description: SPORE_WRITE_DESCRIPTION, inputRepair: d.inputRepair?.replace('myco_spores', SPORE_WRITE_TOOL),
      inputSchema: { ...d.inputSchema, required: ['op'], properties: { ...d.inputSchema.properties, op: { ...d.inputSchema.properties.op!, description: 'Operation; required' } } },
    })),
  ];
}
