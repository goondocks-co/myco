import { captureMask, maskFields } from '../core/capture-mask.js';
import { projectExternal, externalFilter } from './external-projection.js';
import { SERVER_INSTRUCTIONS, FIRST_MODERN_REVISION, servedMcpVersions } from '@goondocks/myco-shared/mcp-protocol';
/**
 * The MCP protocol server for one request.
 *
 * `tools/list` filters the registered operations through their authorization
 * declarations and the caller's grant or task allowlist. `tools/call` validates the
 * arguments against the definition, resolves the op through the registry, and
 * runs the handler with the caller's context. A result carries the serialized
 * text for an agent and the raw value under `structuredContent.result` for a
 * client that wants the shape entire.
 *
 * A refusal the caller can repair — bad arguments, an op not served, a rule the
 * call did not meet, a credential that ended — is a result flagged `isError`,
 * as the protocol asks of an error that originates in the tool: its text is the
 * `{ ok: false, error }` an agent reads, with the `code` where the tool names
 * one (`refusalOf` answers `tool_failure` where it names none), so a client,
 * telemetry and a run's record all read it as refused. Only a name this
 * principal may not call is a JSON-RPC error, whose `data.code` (`unknown_tool`)
 * the member-side CLI classifies (`packages/myco/src/mcp/client-call.ts`
 * `classifyMcpError`); a storage fault is the pipeline's retryable answer.
 *
 * A grant and a run are judged before validation: a (tool, op) off the
 * principal's allowlist, or a `project` naming any Project but the
 * principal's own, is refused exactly as a tool that does not exist — a
 * probing caller cannot tell "not on this surface" from "not a tool", and the
 * refusal names nothing about any Project. A write that names no Project at
 * all is refused here too, for every principal whose credential is not already
 * bound to one. This is the one chokepoint: no handler judges a principal's
 * surface, or its tenancy, for itself.
 *
 * The low-level `Server` is used deliberately: the SDK's `McpServer` answers a
 * thrown error as an `isError` result of bare text, which drops the code and the
 * repair call a refusal carries, and an unknown tool with no code at all.
 */
import { ProtocolError, Server, SUPPORTED_PROTOCOL_VERSIONS, type Tool } from '@modelcontextprotocol/server';
import { acceptedActions } from '../core/run-postconditions.js';
import { RunWriteExpired } from '../core/run-write-store.js';
import { isServedTool, isWriteOp, NO_OP, PROJECT_PIVOT, type AnyTool } from '../core/tool-catalogue.js';
import { emit } from '../telemetry.js';
import { projectForRemote } from '../core/remotes.js';
import { normalizeRemote } from '@goondocks/myco-shared/member-protocol';
import { boundProject, namedProject, principalFields, recordRunToolCall, refusalOf, type ToolContext, type ProtocolContext } from './context.js';
import { resolveTenancyArgument } from '../api/scope.js';
import { TOOL_DEFINITIONS, definitionOf, type ToolDefinition } from './definitions.js';
import { externalDefinitions, isExternalCall } from './external.js';
import { entryFor, opOf, TOOL_REGISTRY, type RegistryEntry } from './registry.js';
import { taskWorkEnabled } from '../core/settings.js';
import { ALWAYS_ALLOWED, isRunCall, runDefinitions, RUN_TOOL_REGISTRY } from './run-surface.js';
import { REQUIRED_REPOSITORY_TASKS } from '@goondocks/myco-shared/repository';
import { RUN_ANSWER_BYTES } from '../core/read-window.js';
import { answerBytes } from '../core/material-pages.js';
import { normalizeInput, ToolError, unknownTool, validateInput, type ToolInput } from './validate.js';
import { SessionMaterialPendingError } from '../db/sessions/material.js';
import { authorizeDeclaration, type AuthorizationResource } from '../auth/authorization.js';
import { GrantEndedError } from '../auth/write-authority-store.js';
import { TokenRevokedError } from '../telemetry.js';
import { authorizeTool, readToolAuthorization } from '../auth/mcp-authorization.js';

const SERVER_NAME = 'myco';

/**
 * What the Deployment tells a client about itself at `initialize`.
 *
 * A client reads this once, before any `tools/list`, and it is the only place
 * the tenancy rule can reach an agent that never starts a Myco-hooked session.
 * Held under `SERVER_INSTRUCTIONS_MAX_BYTES` by `mcp.test.ts`: it rides every
 * handshake, and a long one costs the agent context before it has asked
 * anything.
 */
export { SERVER_INSTRUCTIONS };

/**
 * What a run's credential is told at `initialize`.
 *
 * A run is bound to its own Project and its surface is its task's declared
 * tools, so the member string's tenancy rule and its plan and Cortex guidance
 * are all false here. `tools/list` is the whole of what this run may call.
 */
export const RUN_INSTRUCTIONS = runInstructionsFor(null);

/** The run instructions, naming the actions its task's close rule accepts where the task has one, so the refusal is the backstop rather than the channel. */
export function runInstructionsFor(accepted: readonly string[] | null): string {
  if (accepted?.length === 0) return 'You maintain project memory from the offered group only. Use the single answer tool. After an accepted answer, end your response; no report or other closing call is needed.';
  const close = accepted === null
    ? 'Close by filing `myco_run` op "report" with what this pass did. A pass that found nothing to do reports that.'
    : `Close by filing \`myco_run\` op "report" with what this pass did, under action ${accepted.map((a) => `"${a}"`).join(' or ')}; no other action is accepted.`;
  return [
    'Myco is this project\'s memory. You are one run, working in one project.',
    '',
    'Your tools are exactly what `tools/list` answers; there are no others, and the project argument is optional because you may name only your own.',
    '',
    'Survey by previews and read a body in full only where you mean to act on it: full reads are counted against this run\'s budget.',
    '',
    close,
    'Every myco_run call requires an explicit op. After the report is accepted, end your response. The runner ends the session; there is no separate close call.',
  ].join('\n');
}

/**
 * What an External Agent grant is told at `initialize`.
 *
 * A grant is bound to one Project, holds no Myco session, and reaches reads
 * plus two spore writes; the member string's plan write and its unnamed-write
 * refusal do not apply to it.
 */
export const GRANT_INSTRUCTIONS = [
  'Myco is this project\'s memory: sessions that happened, spores (durable observations), and plans.',
  '',
  'This access key is bound to one project. The `project` argument is optional, and may name only that project.',
  '',
  'Reach for it when you need why rather than what: a prior decision, a gotcha, how a subsystem came to be this way. Search with `myco_search`, then fetch a hit in full by its id.',
  '',
  'Record what you found with `myco_spores` op "save". You hold no Myco session, so cite the pull request or commit that produced the finding instead.',
].join('\n');

/** The ceiling on what rides every handshake. */
export const SERVER_INSTRUCTIONS_MAX_BYTES = 2048;
/** The JSON-RPC error code a call no tool answered carries; `data.code` carries the name. */
const TOOL_ERROR_CODE = -32000;
/**
 * The first protocol revision of the SDK's modern era. The Deployment serves the
 * revisions before it, by declaration: the low-level `Server` registers a
 * `server/discover` handler exactly when a modern revision is in its list, and
 * a client that hears a discover answer skips the `initialize` handshake and
 * envelopes its requests — a dialect the per-request JSON transport does not
 * speak. The SDK's own default list holds no modern revision today; the filter
 * keeps that true whatever the default becomes, and `mcp.test.ts` pins it.
 */
export { FIRST_MODERN_REVISION };
/** Every revision the Deployment serves; a client probing for a later era is answered method-not-found and runs the legacy handshake. */
export const SERVED_PROTOCOL_VERSIONS: readonly string[] = servedMcpVersions(SUPPORTED_PROTOCOL_VERSIONS);

/**
 * A call's reply: the result as JSON text an agent reads and whole under
 * `structuredContent.result`. A refusal is flagged `isError`, as the protocol
 * asks of an error that originates in the tool; its result is what the tool
 * answered, naming its `code` where the tool names one.
 */
function reply(result: unknown, refused: boolean) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: { result }, ...(refused ? { isError: true } : {}) };
}

/** An answer past what a harness holds whole, refused saying how to ask for less rather than lost to a file its run cannot read. */
function answerHeldWhole(result: unknown): unknown {
  const bytes = answerBytes({ result });
  if (bytes <= RUN_ANSWER_BYTES) return result;
  return { ok: false, code: 'answer_too_long', error: `this answer is ${bytes} bytes, past the ${RUN_ANSWER_BYTES} one answer may carry: ask for less, with a smaller limit or a narrower search` };
}

const toolError = (err: ToolError): ProtocolError => new ProtocolError(TOOL_ERROR_CODE, err.message, { code: err.code });

/**
 * The refusal for a write that names no Project.
 *
 * A member credential reaches every Project of the Deployment and a read falls
 * back to the request's own Project, so an unnamed write would land wherever
 * the transport happened to point. It is the caller's own argument fault and
 * the message says how to fix it, which is what separates it from the
 * `unknown_tool` a caller gets for a surface it may not see.
 */
const missingProject = (tool: string): ToolError =>
  new ToolError('invalid_input', `Missing required argument '${PROJECT_PIVOT}' for tool ${tool}: a write names the project id or the repository's git remote`);

/**
 * Whether a bound principal's tenancy argument names its own Project by the
 * repository's git remote rather than by the id.
 *
 * `SERVER_INSTRUCTIONS` tells every caller a remote is acceptable, so a run or a
 * grant naming its own Project by remote is admitted rather than answered as a
 * tool that does not exist. One primary-key lookup, and only for a bound
 * principal that named something other than its own id.
 */
async function namesBoundProject(ctx: Pick<ToolContext, 'env'>, named: unknown, bound: string): Promise<boolean> {
  if (typeof named !== 'string') return false;
  const remote = normalizeRemote(named);
  return remote !== null && (await projectForRemote(ctx.env.db, remote)) === bound;
}

/**
 * What one principal may see and call, decided once.
 *
 * The principal is read here and nowhere else on this path: `tools/list`, the
 * surface check, op resolution and dispatch all read this value, so a second
 * opinion about who is calling cannot be added to a handler. `definitionOf`
 * answering undefined is the whole of "you may not call this" — a name that is
 * not a tool and a tool off this surface are the same refusal.
 */
interface Surface {
  principalKind: ToolContext['principal']['kind'];
  memberId: string | null;
  instructions: string;
  definitions: readonly ToolDefinition[];
  definitionOf(name: string): ToolDefinition | undefined;
  opOf(name: string, input: ToolInput): string;
  allows(name: string, op: string): boolean;
  admits?(ctx: ProtocolContext): Promise<(name: string, op: string) => boolean>;
  entryFor(name: string, op: string): RegistryEntry | undefined;
  /** What the caller receives for a tool's result. */
  answer(result: unknown): unknown;
}

const servedOnly = (name: string): ToolDefinition | undefined => definitionOf(name);

/** The surface this principal calls through. */
function surfaceFor(ctx: Pick<ToolContext, 'principal'>): Surface {
  const p = ctx.principal;
  if (p.kind === 'grant') {
    return {
      principalKind: 'grant', memberId: null,
      instructions: GRANT_INSTRUCTIONS,
      definitions: externalDefinitions(),
      definitionOf: servedOnly,
      opOf,
      allows: (name, op) => isServedTool(name) && isExternalCall(name, op),
      entryFor,
      answer: (result) => result,
    };
  }
  if (p.kind === 'run') {
    const definitions = runDefinitions(p.allow,p.task);
    return {
      principalKind: 'run', memberId: null,
      instructions: runInstructionsFor(acceptedActions(p.task)),
      definitions,
      definitionOf: (name) => definitions.find(definition => definition.name === name),
      opOf: (name, input) => runOpOf(name, input),
      allows: (name, op) => isRunCall(p.allow, name as AnyTool, op),
      admits: async (scope) => {
        const enabled = scope.projectId !== null && await taskWorkEnabled(scope.env.db, scope.projectId, p.task, { dryRun: p.dryRun });
        return (name, op) => enabled || (name === ALWAYS_ALLOWED.tool && op === ALWAYS_ALLOWED.op);
      },
      entryFor: runEntryFor,
      answer: p.task !== null && REQUIRED_REPOSITORY_TASKS.includes(p.task) ? (result) => result : answerHeldWhole,
    };
  }
  return {
    principalKind: 'member', memberId: p.memberId,
    instructions: SERVER_INSTRUCTIONS,
    definitions: TOOL_DEFINITIONS,
    definitionOf: servedOnly,
    opOf,
    allows: () => true,
    entryFor,
    answer: (result) => result,
  };
}

/** The op a run's call resolves to, over whichever registry keys the tool. */
function runOpOf(name: string, input: ToolInput): string {
  const run = RUN_TOOL_REGISTRY[name];
  if (run === undefined) return isServedTool(name) ? opOf(name, input) : NO_OP;
  return typeof input.op === 'string' ? input.op : run.defaultOp;
}

/** The entry for a run's call, over whichever registry keys the tool. */
function runEntryFor(name: string, op: string): RegistryEntry | undefined {
  const run = RUN_TOOL_REGISTRY[name];
  if (run !== undefined) return run.ops[op];
  return isServedTool(name) ? entryFor(name, op) : undefined;
}

function filterDefinitions(surface: Surface, allowed: (name: string, op: string) => boolean): ToolDefinition[] {
  return surface.definitions.flatMap((definition) => {
    const property = definition.inputSchema.properties.op;
    const ops = property?.enum?.filter((value): value is string => typeof value === 'string');
    if (ops === undefined) return allowed(definition.name, NO_OP) ? [definition] : [];
    const permitted = ops.filter((op) => allowed(definition.name, op));
    if (permitted.length === 0) return [];
    if (permitted.length === ops.length) return [definition];
    return [{ ...definition, inputSchema: { ...definition.inputSchema, properties: { ...definition.inputSchema.properties, op: { ...property, enum: permitted } } } }];
  });
}

/** Tool discovery applies the dispatch declarations to the current stored identity. */
export async function authorizedDefinitionsFor(ctx: ProtocolContext): Promise<readonly ToolDefinition[]> {
  const surface = surfaceFor(ctx);
  const { subject, resourceFor } = await readToolAuthorization(ctx);
  if (!subject.live) throw unknownTool('tools/list');
  const admits = await surface.admits?.(ctx);
  const decisions = new Map<string, boolean>();
  const resources = new Map<string, AuthorizationResource>();
  for (const definition of surface.definitions) {
    const ops = definition.inputSchema.properties.op?.enum?.filter((value): value is string => typeof value === 'string') ?? [NO_OP];
    for (const op of ops) {
      const declaration = surface.entryFor(definition.name, op)?.authorization;
      if (declaration === undefined || !surface.allows(definition.name, op)
        || (admits !== undefined && !admits(definition.name, op))) continue;
      const key = `${declaration.resolver}:${declaration.resource}`;
      let resource = resources.get(key);
      if (resource === undefined) {
        resource = ctx.projectId === null
          ? { kind: declaration.resource, deploymentId: subject.deploymentId, exists: true }
          : resourceFor(declaration);
        resources.set(key, resource);
      }
      const actions = typeof declaration.action === 'string' ? [declaration.action] : declaration.action.actions;
      const permitted = actions.some((action) => authorizeDeclaration(subject, { ...declaration, action }, {}, resource));
      decisions.set(`${definition.name}:${op}`, permitted);
    }
  }
  return filterDefinitions(surface, (name, op) => decisions.get(`${name}:${op}`) === true);
}

const MEMBER_WRITE_ENDED = 'Nothing was saved: the credential behind this call is no longer live (rotated, revoked or expired), or its member was removed. Repeat this call; if it is refused again, run `myco member join` with a new invitation and repeat it.';
const GRANT_WRITE_ENDED = 'Nothing was saved: the access key behind this call was revoked or expired, or no longer belongs to this Project. Ask a Project admin for a new access key, then repeat this call.';

/**
 * Run one tool call for this context: the principal's surface, validation, op
 * resolution, authorization, the handler. Every failure leaves as a `ToolError`.
 * `admitted` hears the `(tool, op)` after the operation is authorized.
 */
export async function callTool(ctx: ProtocolContext, name: string, args: unknown, admitted?: (call: { tool: AnyTool; op: string }) => void): Promise<{ tool: AnyTool; op: string; result: unknown }> {
  const surface = surfaceFor(ctx);
  const definition = surface.definitionOf(name);
  if (definition === undefined) throw unknownTool(name);
  const input = normalizeInput(args);
  const bound = boundProject(ctx);
  const named = input[PROJECT_PIVOT];
  if (bound !== null && named !== undefined && named !== bound && !(await namesBoundProject(ctx, named, bound))) throw unknownTool(name);
  const op = surface.opOf(name, input);
  if (!surface.allows(name, op)) throw unknownTool(name);
  validateInput(definition, input);
  if (isWriteOp(name as AnyTool, op) && bound === null && namedProject(input) === undefined) throw missingProject(name);
  const entry = surface.entryFor(name, op);
  if (entry === undefined) throw new ToolError('invalid_input', `Unknown op '${op}' for tool ${name}`);
  if (entry.authorization === undefined || entry.authorization.transport !== 'mcp' || !entry.authorization.subjects.includes(surface.principalKind)) throw unknownTool(name);
  if ('notServed' in entry) {
    throw new ToolError('not_served', entry.notServed === 'never'
      ? `${name} op '${op}' is not offered by a Deployment`
      : `${name} op '${op}' is not yet served by this Deployment (${entry.notServed})`);
  }
  let scoped: ToolContext;
  const project = namedProject(input);
  if (ctx.projectId === null || (surface.memberId !== null && project !== undefined)) {
    if (project === undefined) throw new ToolError('invalid_input', `Missing required argument '${PROJECT_PIVOT}' for tool ${name}: this connection has no default project`);
    if (surface.memberId === null) throw unknownTool(name);
    const scope = await resolveTenancyArgument(ctx.env.db, { id: surface.memberId }, project);
    if (scope === null) {
      if (ctx.projectId === null) throw new ToolError('invalid_input', 'Project not found');
      return { tool: name as AnyTool, op, result: { ok: false, error: 'Project not found', ...(name === 'myco_agent' ? { op } : {}) } };
    }
    scoped = { ...ctx, projectId: scope.projectId };
  } else scoped = ctx;
  const admits = await surface.admits?.(scoped);
  if (admits !== undefined && !admits(name, op)) throw unknownTool(name);
  if (!(await authorizeTool(scoped, entry.authorization, input))) throw unknownTool(name);
  admitted?.({ tool: name as AnyTool, op });
  try {
    const fields = entry.textFields;
    const admittedInput = fields?.some(field => input[field] !== undefined) ? maskFields(await captureMask(scoped.env), input, fields) : input;
    const result = externalFilter(scoped.principal.kind, input)
      ? { ok: false, error: 'identity filters are not available' }
      : projectExternal(scoped.principal.kind, await entry.handler(admittedInput, scoped));
    return { tool: name as AnyTool, op, result };
  } catch (error) {
    if (error instanceof RunWriteExpired) throw new ToolError('tool_call_failed', error.message);
    if (error instanceof TokenRevokedError) throw new ToolError('tool_call_failed', MEMBER_WRITE_ENDED);
    if (error instanceof GrantEndedError) throw new ToolError('tool_call_failed', GRANT_WRITE_ENDED);
    if (error instanceof SessionMaterialPendingError) throw new ToolError('tool_call_failed', error.message);
    throw error;
  }
}

/**
 * The protocol server for one request. A failure that is not the caller's — a
 * storage fault — is handed to `onFailure` for the pipeline to answer as
 * retryable, with the JSON-RPC error that leaves the transport standing in.
 */
export function createProtocolServer(ctx: ProtocolContext, version: string, onFailure: (err: unknown) => void): Server {
  const server = new Server(
    { name: SERVER_NAME, version },
    { capabilities: { tools: {} }, instructions: surfaceFor(ctx).instructions, supportedProtocolVersions: [...SERVED_PROTOCOL_VERSIONS] },
  );

  server.setRequestHandler('tools/list', async () => {
    try {
      return { tools: (await authorizedDefinitionsFor(ctx)).map((d) => ({ name: d.name, description: d.description, inputSchema: d.inputSchema as unknown as Tool['inputSchema'], annotations: d.annotations })) };
    } catch (error) {
      if (!(error instanceof ToolError)) onFailure(error);
      throw toolError(error instanceof ToolError ? error : new ToolError('tool_call_failed', 'the Deployment could not list tools'));
    }
  });

  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args } = request.params;
    // Every call a run's surface admits is recorded against the run, answered or
    // failed, with what a failure said: an empty list against a closed run is how
    // a harness that never dialled the Deployment is read, and a failed call is
    // how a run cut short by a failing tool is.
    const began = Date.now();
    let admission: { tool: AnyTool; op: string } | null = null;
    let answered: { tool: string; op?: string; result: unknown };
    try {
      const call = await callTool(ctx, name, args, (admitted) => { admission = admitted; });
      answered = { tool: call.tool, op: call.op, result: surfaceFor(ctx).answer(call.result) };
    } catch (err) {
      if (!(err instanceof ToolError)) onFailure(err);
      const failure = err instanceof ToolError ? err : new ToolError('tool_call_failed', 'the Deployment could not complete the call');
      // Set inside `callTool`, which control-flow narrowing does not follow.
      const admitted = admission as { tool: AnyTool; op: string } | null;
      if (failure.code === 'unknown_tool' || !(err instanceof ToolError)) {
        // A refused call is named in telemetry and writes nothing: a credential may
        // not turn calls it is not admitted to make into rows.
        emit({ kind: 'mcp_tool', tool: surfaceFor(ctx).definitionOf(name) === undefined ? 'unknown' : name, status: failure.code, ...principalFields(ctx) });
        if (admitted !== null && ctx.projectId !== null) {
          await recordRunToolCall(ctx, { ...admitted, durationMs: Date.now() - began, failure: { code: failure.code, message: failure.message } });
        }
        throw toolError(failure);
      }
      answered = { tool: admitted?.tool ?? name, ...(admitted === null ? {} : { op: admitted.op }), result: { ok: false, code: failure.code, error: failure.message } };
    }
    const refusal = refusalOf(answered.result);
    if (refusal !== null) emit({ kind: 'mcp_tool', tool: answered.tool, ...(answered.op === undefined ? {} : { op: answered.op }), status: refusal.code, ...principalFields(ctx) });
    if (answered.op !== undefined && ctx.projectId !== null) {
      await recordRunToolCall(ctx, { tool: answered.tool, op: answered.op, durationMs: Date.now() - began, ...(refusal === null ? {} : { failure: refusal }) });
    }
    return reply(answered.result, refusal !== null);
  });

  return server;
}
