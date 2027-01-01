import { UNREADABLE_SECRETS_REFUSAL } from '../core/capture-mask.js';
import { SecretOpenError } from '../core/secrets.js';
import { namesIdentity, projectExternal } from './external-projection.js';
import { SERVER_INSTRUCTIONS, FIRST_MODERN_REVISION, servedMcpVersions } from '@goondocks/myco-shared/mcp-protocol';
/**
 * The MCP protocol server for one request.
 *
 * `tools/list` filters the registered operations through their authorization
 * declarations and the caller's grant or task allowlist. `tools/call` validates the
 * arguments against the definition, resolves the op through the registry,
 * decides the call, and runs its handler over the store that decision binds, so
 * two calls of one array share neither. A result carries the serialized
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
 * Grant and run allowlists filter names and operations before validation.
 * A Project outside an offered operation's binding receives the same tool
 * refusal as an absent Project. A member write requires an explicit target.
 *
 * The low-level `Server` is used deliberately: the SDK's `McpServer` answers a
 * thrown error as an `isError` result of bare text, which drops the code and the
 * repair call a refusal carries, and an unknown tool with no code at all.
 */
import { ProtocolError, Server, SUPPORTED_PROTOCOL_VERSIONS, type Tool } from '@modelcontextprotocol/server';
import { acceptedActions } from '../core/run-postconditions.js';
import { RunWorkOff, RunWriteExpired } from '../core/run-write-store.js';
import type { RunAccount } from '../core/run-account.js';
import { isServedTool, NO_OP, PROJECT_PIVOT, SPORE_WRITE_TOOL, type AnyTool, type ServedTool } from '../core/tool-catalogue.js';
import { TASK_TOOLS } from '../core/task-catalogue.js';
import { emit } from '../telemetry.js';
import { principalFields, refusalOf, type ProtocolContext } from './context.js';
import { TOOL_DEFINITIONS, definitionOf, offeringOps, type ToolDefinition } from './definitions.js';
import { externalDefinitions, externalElsewhere, externalOp, externalTool, isExternalOffer } from './external.js';
import { entryFor, opOf, type RegistryEntry } from './registry.js';
import { offerSkill } from './skills-extension.js';
import { isRunCall, runAllowlist, runDefinitions, RUN_TOOL_REGISTRY } from './run-surface.js';
import { REQUIRED_REPOSITORY_TASKS } from '@goondocks/myco-shared/repository';
import { RUN_ANSWER_BYTES } from '../core/read-window.js';
import { answerBytes } from '../core/material-pages.js';
import { normalizeInput, ToolError, unknownTool, validateInput, type ToolInput } from './validate.js';
import { SessionMaterialPendingError } from '../db/sessions/material.js';
import { GrantEndedError } from '../auth/write-authority-store.js';
import { TokenRevokedError } from '../telemetry.js';
import { admittedAccount, projectsAction, type AuthorizationSubject } from '../auth/authorization.js';
import { authorizeTool, toolProjection } from '../auth/mcp-authorization.js';
import { MemberWriteRefused, ProjectWriteRefused } from '../auth/member-write-store.js';
import { isOperationHandler } from '../auth/operation-handler.js';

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
  'New to Myco? Call `myco_skills` {"op":"get","id":"myco"} once: it returns the guide to using these tools well.',
  '',
  `Record what you found with \`${SPORE_WRITE_TOOL}\` op "save". You hold no Myco session, so cite the pull request or commit that produced the finding instead.`,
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
 * What one principal may see and call, decided once.
 *
 * The principal is read here and nowhere else on this path: `tools/list`, the
 * surface check, op resolution and dispatch all read this value, so a second
 * opinion about who is calling cannot be added to a handler. `definitionOf`
 * answering undefined is the whole of "you may not call this" — a name that is
 * not a tool and a tool off this surface are the same refusal.
 */
interface Surface {
  instructions: string;
  definitions: readonly ToolDefinition[];
  definitionOf(name: string): ToolDefinition | undefined;
  opOf(name: string, input: ToolInput): string;
  allows(name: string, op: string): boolean;
  entryFor(name: string, op: string): RegistryEntry | undefined;
  /** The registry's tool behind an advertised name, where the two differ. */
  tool?(name: string): string;
  /** What to call instead, where this surface answers the op under another name. */
  elsewhere?(name: string, op: string): string | null;
  /** Whether the Myco skill is sent: only to a caller that holds no copy on disk. */
  sendsSkill?: true;
  /** What the caller receives for a tool's result. */
  answer(result: unknown): unknown;
}


/** The surface this principal calls through. */
function surfaceFor(ctx: Pick<ProtocolContext, 'principal'>): Surface {
  const p = ctx.principal;
  if (p.kind === 'grant') {
    const definitions = externalDefinitions();
    return {
      instructions: GRANT_INSTRUCTIONS,
      sendsSkill: true,
      definitions,
      definitionOf: (name) => definitions.find((definition) => definition.name === name),
      opOf: externalOp,
      allows: isExternalOffer,
      entryFor: (name, op) => entryFor(externalTool(name) as ServedTool, op),
      tool: externalTool,
      elsewhere: externalElsewhere,
      answer: (result) => result,
    };
  }
  if (p.kind === 'run') {
    const definitions = runDefinitions(p.allow,p.task);
    return {
      instructions: runInstructionsFor(acceptedActions(p.task)),
      definitions,
      definitionOf: (name) => definitions.find(definition => definition.name === name),
      opOf: (name, input) => runOpOf(name, input),
      allows: (name, op) => isRunCall(p.allow, name as AnyTool, op),
      entryFor: runEntryFor,
      answer: p.task !== null && REQUIRED_REPOSITORY_TASKS.includes(p.task) ? (result) => result : answerHeldWhole,
    };
  }
  return {
    instructions: SERVER_INSTRUCTIONS,
    definitions: TOOL_DEFINITIONS,
    definitionOf,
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

const toolOf = (surface: Surface, name: string): AnyTool => (surface.tool?.(name) ?? name) as AnyTool;

function filterDefinitions(surface: Surface, allowed: (name: string, op: string) => boolean): ToolDefinition[] {
  return surface.definitions.flatMap((definition) => {
    const property = definition.inputSchema.properties.op;
    const ops = property?.enum?.filter((value): value is string => typeof value === 'string');
    if (ops === undefined) return allowed(definition.name, NO_OP) ? [definition] : [];
    const permitted = ops.filter((op) => allowed(definition.name, op));
    if (permitted.length === 0) return [];
    if (permitted.length === ops.length) return [definition];
    return [offeringOps(definition, permitted)];
  });
}

/** Tool discovery applies the dispatch declarations to the current stored identity. */
export async function authorizedDefinitionsFor(ctx: ProtocolContext): Promise<readonly ToolDefinition[]> {
  const surface = surfaceFor(ctx);
  const projection = await toolProjection(ctx);
  return filterDefinitions(surface, (name, op) => {
    if (!surface.allows(name, op)) return false;
    const declaration = surface.entryFor(name, op)?.authorization;
    return !!declaration && projection(declaration, { name: toolOf(surface, name), op });
  });
}

/** The fields `tools/list` writes for one definition. */
export function listedTools(definitions: readonly ToolDefinition[]) {
  return definitions.map((d) => ({ name: d.name, description: d.description, inputSchema: d.inputSchema as unknown as Tool['inputSchema'], annotations: d.annotations }));
}

const OFFER = 'offer';

function offerSubject(kind: 'member' | 'grant' | 'run', role: 'member' | 'admin' = 'member'): AuthorizationSubject {
  if (kind === 'member') return { kind, deploymentId: OFFER, transport: 'mcp', live: true, memberId: OFFER, role };
  if (kind === 'grant') return { kind, deploymentId: OFFER, transport: 'mcp', live: true, grantId: OFFER, projectId: OFFER };
  return { kind, deploymentId: OFFER, transport: 'mcp', live: true, projectId: OFFER, runId: OFFER, tokenId: OFFER, attempt: 1 };
}

function offerPrincipal(kind: 'member' | 'grant' | 'run', task: string | null = null, dryRun = false): ProtocolContext['principal'] {
  if (kind === 'member') return { kind, memberId: OFFER, machineId: OFFER, tokenId: OFFER };
  if (kind === 'grant') return { kind, grantId: OFFER };
  return { kind, runId: OFFER, task, tokenId: OFFER, allow: runAllowlist(task === null ? [] : TASK_TOOLS[task] ?? [], { dryRun }) };
}

function staticallyOffered(surface: Surface, subject: AuthorizationSubject): ToolDefinition[] {
  return filterDefinitions(surface, (name, op) => {
    if (!surface.allows(name, op)) return false;
    const declaration = surface.entryFor(name, op)?.authorization;
    return !!declaration && projectsAction(subject, declaration, {
      projectId: subject.projectId, runId: subject.runId, tokenId: subject.tokenId, attempt: subject.attempt,
    });
  });
}

/**
 * The listing this kind of caller is offered, after the registry and policy
 * filters, with the wire fields `tools/list` writes. Worked out from the
 * catalogues and fixed subject evidence: no database read.
 */
export function listedOfferForKind(kind: 'member' | 'grant' | 'run') {
  if (kind === 'member') {
    return (['member', 'admin'] as const).map((role) => listedTools(staticallyOffered(surfaceFor({ principal: offerPrincipal('member') }), offerSubject('member', role))));
  }
  if (kind === 'grant') return listedTools(staticallyOffered(surfaceFor({ principal: offerPrincipal('grant') }), offerSubject('grant')));
  return Object.keys(TASK_TOOLS).flatMap((task) => [false, true].map((dryRun) =>
    listedTools(staticallyOffered(surfaceFor({ principal: offerPrincipal('run', task, dryRun) }), offerSubject('run')))));
}

const MEMBER_WRITE_ENDED = 'Nothing was saved: the credential behind this call is no longer live (rotated, revoked or expired), or its member was removed. Repeat this call; if it is refused again, run `myco member join` with a new invitation and repeat it.';
const MEMBER_WRITE_CHANGED = 'Nothing was saved: what this member may do on this Deployment changed while the call ran. Repeat this call.';
const PROJECT_WRITE_CHANGED = 'Nothing was saved: the Project this call names, or this member\'s access to it, changed while the call ran. Repeat this call.';
/** A call may save in more than one step, so this says what stopped rather than that nothing landed. */
const RUN_WORK_STOPPED = 'This call was stopped: the Project was archived, or turned off the work this run does, while the call ran. End this pass.';
const GRANT_WRITE_ENDED = 'Nothing was saved: the access key behind this call was revoked or expired, or no longer belongs to this Project. Ask a Project admin for a new access key, then repeat this call.';

/** One authorized `(tool, op)`, with where it is recorded when a run made it. */
interface AdmittedCall { tool: AnyTool; op: string; account: RunAccount | null }

/**
 * Run one tool call for this principal: its surface, validation, op resolution,
 * authorization, the handler over the store that decision binds. Every failure
 * leaves as a `ToolError`. `admitted` hears the call after it is authorized.
 */
export async function callTool(ctx: ProtocolContext, name: string, args: unknown, admitted?: (call: AdmittedCall) => void): Promise<{ tool: AnyTool; op: string; result: unknown }> {
  const surface = surfaceFor(ctx);
  const definition = surface.definitionOf(name);
  if (definition === undefined) throw unknownTool(name);
  const input = normalizeInput(args);
  const op = surface.opOf(name, input);
  if (!surface.allows(name, op)) {
    const elsewhere = surface.elsewhere?.(name, op);
    throw typeof elsewhere === 'string' ? new ToolError('invalid_input', elsewhere) : unknownTool(name);
  }
  const tool = toolOf(surface, name);
  validateInput(definition, input);
  const entry = surface.entryFor(name, op);
  if (entry === undefined) throw new ToolError('invalid_input', `Unknown op '${op}' for tool ${name}`);
  const decision = await authorizeTool(ctx, entry.authorization, input, tool, op,
    'notServed' in entry ? entry.notServed : undefined);
  if ('notServed' in entry) throw unknownTool(name);
  const { handler } = entry;
  const { subject: { kind } } = decision;
  if (!isOperationHandler(handler, entry.authorization)) throw unknownTool(name);
  admitted?.({ tool, op, account: admittedAccount(decision, ctx.env, ctx.now, ctx.clock) });
  try {
    if (kind === 'grant' && namesIdentity(input)) return { tool, op, result: { ok: false, error: 'identity filters are not available' } };
    const { [PROJECT_PIVOT]: _named, ...unnamed } = input;
    const result = await handler.invoke(decision, { env: ctx.env, input: unnamed, now: ctx.now }, ctx.clock);
    return { tool, op, result: kind === 'grant' ? projectExternal(tool, op, result) : result };
  } catch (error) {
    if (error instanceof RunWriteExpired) throw new ToolError('tool_call_failed', error.message);
    if (error instanceof RunWorkOff) throw new ToolError('tool_call_failed', RUN_WORK_STOPPED);
    if (error instanceof TokenRevokedError) throw new ToolError('tool_call_failed', MEMBER_WRITE_ENDED);
    if (error instanceof MemberWriteRefused) throw new ToolError('tool_call_failed', error.stillMember ? MEMBER_WRITE_CHANGED : MEMBER_WRITE_ENDED);
    if (error instanceof ProjectWriteRefused) throw new ToolError('tool_call_failed', PROJECT_WRITE_CHANGED);
    if (error instanceof GrantEndedError) throw new ToolError('tool_call_failed', GRANT_WRITE_ENDED);
    if (error instanceof SecretOpenError) throw new ToolError('tool_call_failed', `This call was not completed. ${UNREADABLE_SECRETS_REFUSAL}`);
    if (error instanceof SessionMaterialPendingError) throw new ToolError('tool_call_failed', error.message);
    throw error;
  }
}

/**
 * The protocol server for one request. A failure that is not the caller's — a
 * storage fault — is handed to `onFailure` for the pipeline to answer as
 * retryable, with the JSON-RPC error that leaves the transport standing in.
 */
export function createProtocolServer(ctx: ProtocolContext, version: string, onFailure: (err: unknown) => void, onToolCall?: () => void): Server {
  const { instructions, sendsSkill } = surfaceFor(ctx);
  const server = new Server(
    { name: SERVER_NAME, version },
    { capabilities: { tools: { listChanged: true } }, instructions, supportedProtocolVersions: [...SERVED_PROTOCOL_VERSIONS] },
  );
  if (sendsSkill) offerSkill(server);

  server.setRequestHandler('tools/list', async () => {
    try {
      return { tools: listedTools(await authorizedDefinitionsFor(ctx)) };
    } catch (error) {
      if (!(error instanceof ToolError)) onFailure(error);
      throw toolError(error instanceof ToolError ? error : new ToolError('tool_call_failed', 'the Deployment could not list tools'));
    }
  });

  server.setRequestHandler('tools/call', async (request) => {
    onToolCall?.();
    const { name, arguments: args } = request.params;
    // Every call a run's surface admits is recorded against the run, answered or
    // failed, with what a failure said: an empty list against a closed run is how
    // a harness that never dialled the Deployment is read, and a failed call is
    // how a run cut short by a failing tool is.
    const began = Date.now();
    let admission: AdmittedCall | null = null;
    let answered: { tool: string; op?: string; result: unknown };
    try {
      const call = await callTool(ctx, name, args, (admitted) => { admission = admitted; });
      answered = { tool: call.tool, op: call.op, result: surfaceFor(ctx).answer(call.result) };
    } catch (err) {
      if (!(err instanceof ToolError)) onFailure(err);
      const failure = err instanceof ToolError ? err : new ToolError('tool_call_failed', 'the Deployment could not complete the call');
      // Set inside `callTool`, which control-flow narrowing does not follow.
      const admitted = admission as AdmittedCall | null;
      if (failure.code === 'unknown_tool' || !(err instanceof ToolError)) {
        // A refused call is named in telemetry and writes nothing: a credential may
        // not turn calls it is not admitted to make into rows.
        emit({ kind: 'mcp_tool', tool: surfaceFor(ctx).definitionOf(name) === undefined ? 'unknown' : name, status: failure.code, ...principalFields(ctx) });
        await admitted?.account?.recordCall({ tool: admitted.tool, op: admitted.op, durationMs: Date.now() - began, failure: { code: failure.code, message: failure.message } });
        throw toolError(failure);
      }
      answered = { tool: admitted?.tool ?? name, ...(admitted === null ? {} : { op: admitted.op }), result: { ok: false, code: failure.code, error: failure.message } };
    }
    const refusal = refusalOf(answered.result);
    if (refusal !== null) emit({ kind: 'mcp_tool', tool: answered.tool, ...(answered.op === undefined ? {} : { op: answered.op }), status: refusal.code, ...principalFields(ctx) });
    if (answered.op !== undefined) {
      await (admission as AdmittedCall | null)?.account?.recordCall({ tool: answered.tool, op: answered.op, durationMs: Date.now() - began, ...(refusal === null ? {} : { failure: refusal }) });
    }
    return reply(answered.result, refusal !== null);
  });

  return server;
}
