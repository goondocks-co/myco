/**
 * Myco extension for Pi.
 *
 * Pi already writes an append-only JSONL per session, so this extension writes
 * no transcript of its own: it hands Pi's own file to the Myco binary, which
 * ships it as byte deltas exactly as it does for every other harness. The
 * store stays Pi's and Myco's retention never touches it.
 *
 * The extension makes no network call. It writes nothing and runs `myco hook
 * <verb>`; the binary owns the credential, the spool, the server-held offset
 * and every refusal. With no binary installed the extension is inert.
 *
 * Pi has no MCP, so Myco's tools are registered natively — enumerated from
 * `myco tool list` at session start rather than declared here, so there is one
 * definition of a tool and a drifted copy cannot exist.
 */
// myco:plugin-marker — Myco owns this file; `myco remove` deletes it while it carries this line.
// myco:member-plugin — a global Myco plugin steps aside for a project that carries this line.
import { spawnSync as startSync, type SpawnSyncReturns } from "node:child_process";
import nodeFs from 'node:fs';
const { accessSync, appendFileSync, closeSync, fstatSync, readSync, renameSync, rmdirSync, readdirSync, constants: fsConstants, lstatSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } = nodeFs;
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Type } from "@sinclair/typebox";

// <myco:shared-helpers>
// </myco:shared-helpers>

const AGENT = "pi";

/** Ceiling on a tool dispatch, longer than a hook because a tool does real work. */
const MYCO_TOOL_TIMEOUT_MS = 10000;
/** The most one tool command may answer. */
const MYCO_TOOL_MAX_BYTES = 10 * 1024 * 1024;

interface ListedTool {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, boolean | { description?: string }> };
}

/**
 * Pi's session id is the basename of its transcript minus the timestamp
 * prefix and extension, matching the id the manifest's discovery pattern
 * captures so both name one session.
 */
function deriveSessionId(transcriptPath: string): string {
  const base = basename(transcriptPath).replace(/\.jsonl$/, "");
  const underscore = base.indexOf("_");
  return underscore === -1 ? base : base.slice(underscore + 1);
}

/** What one `myco tool` command answered. A union local to this file, which stands alone and imports nothing of Myco's. */
type ToolAnswer =
  | { kind: "answered"; result: unknown }
  /** Myco ran and refused, in its own words. */
  | { kind: "refused"; message: string }
  /** The binary never ran. */
  | { kind: "not_started"; reason: string }
  /** The binary ran and gave no answer this file can read. */
  | { kind: "unreadable"; reason: string };

/** Why a binary that did start was stopped before it finished, by the code the spawn reports. */
const STOPPED: Readonly<Record<string, string>> = {
  ETIMEDOUT: `it did not finish within ${MYCO_TOOL_TIMEOUT_MS / 1000} seconds`,
  ENOBUFS: `it answered more than ${MYCO_TOOL_MAX_BYTES / (1024 * 1024)} MB`,
};

/**
 * The one way this extension runs a `myco tool` command: bounded, and decoded whatever status it exits with. Its stderr
 * is for a person at a terminal and is not read; a launch that throws is an answer like any other.
 */
function runMycoTool(directory: string, args: readonly string[]): ToolAnswer {
  let run: SpawnSyncReturns<string>;
  try {
    run = spawnSync(resolveMycoBinary(directory), ["tool", ...args, "--json", "--credential", MYCO_CREDENTIAL_SOURCE], {
      cwd: directory,
      timeout: MYCO_TOOL_TIMEOUT_MS,
      maxBuffer: MYCO_TOOL_MAX_BYTES,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    return { kind: "not_started", reason: errorCode(error) };
  }
  if (run.error) {
    const code = errorCode(run.error);
    return Object.hasOwn(STOPPED, code) ? { kind: "unreadable", reason: STOPPED[code] } : { kind: "not_started", reason: code };
  }
  return decodeToolAnswer(run) ?? { kind: "unreadable", reason: `it exited ${run.status ?? run.signal} without an answer in the expected form` };
}

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? "unknown";
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isOptionalString = (value: unknown): boolean => value === undefined || typeof value === "string";

/**
 * The envelope `myco tool` prints, or null for anything else: a result from a command that succeeded, or a refusal
 * carrying a code and words. A code this file does not know keeps its words.
 */
function decodeToolAnswer(run: SpawnSyncReturns<string>): ToolAnswer | null {
  let envelope: unknown;
  try { envelope = JSON.parse(run.stdout); } catch { return null; }
  if (!isRecord(envelope)) return null;
  if (envelope.ok === true) return run.status === 0 && Object.hasOwn(envelope, "result") ? { kind: "answered", result: envelope.result } : null;
  const refusal = envelope.ok === false && isRecord(envelope.error) ? envelope.error : null;
  return refusal !== null && isText(refusal.code) && isText(refusal.message) ? { kind: "refused", message: refusal.message } : null;
}

/** Whether a listed element carries a name, and the optional fields this file reads in the form it reads them. */
function isListedTool(value: unknown): value is ListedTool {
  if (!isRecord(value) || !isText(value.name) || !isOptionalString(value.description)) return false;
  if (value.inputSchema === undefined) return true;
  if (!isRecord(value.inputSchema)) return false;
  const properties = value.inputSchema.properties;
  return properties === undefined || (isRecord(properties) && Object.values(properties).every((property) =>
    typeof property === "boolean" || (isRecord(property) && isOptionalString(property.description))));
}

/** What a person is told of an answer that carries no result. */
function failureWords(failure: Exclude<ToolAnswer, { kind: "answered" }>): string {
  switch (failure.kind) {
    case "refused": return failure.message;
    case "not_started": return `Myco could not be started on this machine (${failure.reason}).`;
    case "unreadable": return `Myco ran but its answer could not be read: ${failure.reason}.`;
  }
}

/**
 * Every Myco tool the installed binary serves, or null when it could not list them, which is said once.
 *
 * Enumerated rather than declared: the binary answers from the same catalogue
 * the Deployment validates against, so a schema this file could drift from
 * does not exist. Without a list the extension degrades to capture alone.
 */
function listMycoTools(directory: string): ListedTool[] | null {
  const answer = runMycoTool(directory, ["list"]);
  if (answer.kind === "answered" && Array.isArray(answer.result) && answer.result.every(isListedTool)) return answer.result;
  const failure = answer.kind === "answered" ? { kind: "unreadable" as const, reason: "its list of tools is not in the expected form" } : answer;
  noteOnce(`tools-unlisted-${directory}`, `Myco's tools are not available in this session yet, and the next session start tries again: ${failureWords(failure)}`);
  return null;
}

/** Dispatch one Myco tool through the binary; anything but a result is thrown in the words a person can act on. */
function callMycoTool(directory: string, toolName: string, input: unknown): unknown {
  const answer = runMycoTool(directory, ["call", toolName, "--input", JSON.stringify(input ?? {})]);
  if (answer.kind !== "answered") throw new Error(failureWords(answer));
  return answer.result;
}

/**
 * A listed tool's schema as Pi wants it. Every property is accepted as an
 * optional string or object and the binary validates: re-deriving types here
 * would be the second copy this design exists to avoid.
 */
function schemaFor(tool: ListedTool) {
  const properties = tool.inputSchema?.properties ?? {};
  const shape: Record<string, ReturnType<typeof Type.Optional>> = {};
  for (const [key, prop] of Object.entries(properties)) {
    shape[key] = Type.Optional(Type.Any({ description: typeof prop === "boolean" ? undefined : prop.description }));
  }
  return Type.Object(shape);
}

/** The part of Pi's handler context this extension reads: the project and the session's own transcript. */
interface PiContext {
  cwd?: string;
  sessionManager?: { getSessionFile?: () => string | undefined };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default function (pi: any) {
  const directory = process.cwd();
  let registered = false;

  /** Pi hands every handler `(event, ctx)`; the transcript and the project come from the context. */
  const sessionOf = (ctx: PiContext | undefined): { transcriptPath: string; sessionId: string; cwd: string } | null => {
    const transcriptPath = ctx?.sessionManager?.getSessionFile?.();
    if (!transcriptPath) return null;
    return { transcriptPath, sessionId: deriveSessionId(transcriptPath), cwd: ctx?.cwd || directory };
  };

  const registerTools = (): void => {
    if (registered) return;
    const listed = listMycoTools(directory);
    // Every listed tool is read before any is registered, and only a whole list registers: anything else leaves the
    // next session start to try again.
    if (listed === null || listed.length === 0) return;
    registered = true;
    for (const tool of listed) {
      pi.registerTool({
        name: tool.name,
        label: tool.name,
        description: tool.description ?? "",
        parameters: schemaFor(tool),
        // Pi calls execute(toolCallId, params, signal, onUpdate, ctx) and reads `content`; a throw marks the call failed.
        execute: async (_toolCallId: string, params: unknown) => {
          const result = callMycoTool(directory, tool.name, params);
          return { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result ?? null) }], details: result };
        },
      });
    }
  };

  pi.on("session_start", async (_event: unknown, ctx: PiContext) => {
    registerTools();
    const session = sessionOf(ctx);
    if (!session) return;
    const answer = runMycoHook(session.cwd, AGENT, session.sessionId, "session-start", {
      session_id: session.sessionId,
      transcript_path: session.transcriptPath,
      cwd: session.cwd,
    });
    if (answer?.additionalContext) {
      pi.sendMessage(
        { customType: "myco-context", content: answer.additionalContext, display: false },
        { deliverAs: "nextTurn" },
      );
    }
  });

  /**
   * Prompt submit: run the hook and hand the served block back as a custom
   * message. Pi writes the prompt into its own transcript, so nothing is
   * written here, and the prompt id the hook answers with is not stamped.
   */
  pi.on("before_agent_start", async (event: { prompt?: string }, ctx: PiContext) => {
    const session = sessionOf(ctx);
    const text = event?.prompt;
    if (!session || typeof text !== "string" || !text.trim()) return undefined;
    const answer = runMycoHook(session.cwd, AGENT, session.sessionId, "user-prompt-submit", {
      session_id: session.sessionId,
      transcript_path: session.transcriptPath,
      prompt: text,
      cwd: session.cwd,
    });
    if (!answer?.additionalContext) return undefined;
    return { message: { customType: "myco-prompt-context", content: answer.additionalContext, display: false } };
  });

  pi.on("tool_result", async (_event: unknown, ctx: PiContext) => {
    const session = sessionOf(ctx);
    if (!session) return;
    const answer = runMycoHook(session.cwd, AGENT, session.sessionId, "prompt-recall", {
      session_id: session.sessionId,
      transcript_path: session.transcriptPath,
      cwd: session.cwd,
    });
    if (answer?.additionalContext) pi.sendMessage(
      { customType: "myco-prompt-context", content: answer.additionalContext, display: false },
      { deliverAs: "steer" },
    );
  });

  /** Turn end: ship whatever Pi has appended to its transcript since the last pass. */
  pi.on("agent_end", async (_event: unknown, ctx: PiContext) => {
    const session = sessionOf(ctx);
    if (!session) return;
    runMycoHook(session.cwd, AGENT, session.sessionId, "stop", {
      session_id: session.sessionId,
      transcript_path: session.transcriptPath,
      cwd: session.cwd,
    });
  });

  pi.on("session_shutdown", async (_event: unknown, ctx: PiContext) => {
    const session = sessionOf(ctx);
    if (!session) return;
    runMycoHook(session.cwd, AGENT, session.sessionId, "session-end", {
      session_id: session.sessionId,
      transcript_path: session.transcriptPath,
      cwd: session.cwd,
    });
    // A session resumed in a new Pi process takes the session at once.
    releaseSessionClaim(AGENT, session.sessionId);
  });

  pi.on("session_before_compact", async (_event: unknown, ctx: PiContext) => {
    const session = sessionOf(ctx);
    if (!session) return;
    const answer = runMycoHook(session.cwd, AGENT, session.sessionId, "post-compact", {
      session_id: session.sessionId,
      transcript_path: session.transcriptPath,
      cwd: session.cwd,
    });
    if (answer?.additionalContext) {
      pi.sendMessage(
        { customType: "myco-context", content: answer.additionalContext, display: false },
        { deliverAs: "nextTurn" },
      );
    }
  });

  // Last: tell a global Myco extension, loaded after this one, that this
  // project's capture is handled here. A binary that cannot run leaves the
  // global extension capturing rather than both silent.
  if (isRunnableBinary(resolveMycoBinary(directory))) {
    (globalThis as Record<symbol, unknown>)[Symbol.for("myco.member-extension")] = directory;
  }
}
