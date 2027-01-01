/**
 * Myco plugin for Cline.
 *
 * Cline rewrites two whole-file JSON documents per session in place, so no
 * byte offset survives a turn and its own store cannot be shipped as a delta.
 * This plugin writes an append-only transcript instead, at
 * `<MYCO_HOME>/member/transcripts/<routing-key>/cline/<sessionId>.jsonl`, and the Myco
 * binary ships it like any other harness's.
 *
 * The plugin makes no network call. It writes lines and it runs `myco hook
 * <verb>`; the binary owns the credential, the spool, the server-held offset
 * and every refusal. With no binary installed the plugin is inert.
 *
 * Cline is served at reduced tier: capture, tools over MCP, and injection at
 * session start, prompt submit and tool results.
 */
// myco:plugin-marker — Myco owns this file; `myco remove` deletes it while it carries this line.
// myco:member-plugin — a global Myco plugin steps aside for a project that carries this line.
import { spawnSync as startSync } from "node:child_process";
import nodeFs from 'node:fs';
const { accessSync, appendFileSync, closeSync, fstatSync, readSync, renameSync, rmdirSync, readdirSync, constants: fsConstants, lstatSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } = nodeFs;
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// <myco:shared-helpers>
// </myco:shared-helpers>

const AGENT = "cline";

/** Marks a message this plugin injected, so it is never captured as a prompt. */
const MYCO_METADATA_MARKER = "myco";

/** Heading placed above injected context so the model sees a labelled block. */
const CONTEXT_HEADING = "## Myco - Project Context\n\n";

/**
 * Cline's model-facing user message wraps the real prompt in a mode envelope
 * while its session metadata keeps the clean text. The hook context exposes
 * the model-facing form, so the envelope is stripped at the boundary; the
 * server-side parser strips it again for anything that reaches it unstripped.
 */
const USER_INPUT_ENVELOPES: ReadonlyArray<{ open: string; close: string }> = [
  { open: '<user_input mode="act">', close: "</user_input>" },
  { open: '<user_input mode="plan">', close: "</user_input>" },
];

const sessions = new Map<string, { directory: string; promptId?: string; lastSubmission?: string; startContext?: string }>();
const SUBMISSION_METADATA_KEY = "mycoSubmissionId";
const submissionKeys = new WeakMap<object, string>();
let submissionOrdinal = 0;
let hostSession: { sessionId: string; directory: string; leadAgentId?: string } | undefined;


function nowIso(): string {
  return new Date().toISOString();
}

function stripEnvelope(text: string): string {
  for (const { open, close } of USER_INPUT_ENVELOPES) {
    const trimmed = text.trim();
    if (trimmed.startsWith(open) && trimmed.endsWith(close)) {
      return trimmed.slice(open.length, trimmed.length - close.length).trim();
    }
  }
  return text;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isContextMessage(message: any): boolean {
  return message?.metadata?.[MYCO_METADATA_MARKER] === true || message?.metadata?.displayRole === "system";
}

function clineContext(input: any, context: any) {
  const snapshot = input?.snapshot ?? context;
  const rootSessionId = snapshot?.session?.sessionId ?? hostSession?.sessionId;
  const agentId = typeof snapshot?.agentId === "string" ? snapshot.agentId : undefined;
  if (hostSession !== undefined && hostSession.leadAgentId === undefined && !snapshot?.parentAgentId && agentId !== undefined) hostSession.leadAgentId = agentId;
  const child = snapshot?.parentAgentId || (agentId !== undefined && hostSession?.leadAgentId !== undefined && agentId !== hostSession.leadAgentId);
  const sessionId = child ? (rootSessionId !== undefined && agentId !== undefined ? `${rootSessionId}-agent-${agentId}` : undefined) : rootSessionId;
  const directory = snapshot?.workspaceRoot ?? snapshot?.workspaceInfo?.rootPath ?? hostSession?.directory ?? sessions.get(sessionId)?.directory ?? process.cwd();
  return { sessionId, directory, child: Boolean(child) };
}

function contentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n");
}

/** Open a session: the `session` record is written first so attribution can read the cwd from the head. */
function openSession(sessionId: string, directory: string): string | undefined {
  const state = sessions.get(sessionId);
  const startContext = initializeTranscriptSession(directory, AGENT, sessionId).answer?.additionalContext ?? state?.startContext;
  sessions.set(sessionId, { ...state, directory, startContext });
  return startContext;
}

export const MycoClinePlugin = {
  name: "myco",
  manifest: { capabilities: ["hooks"] },

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setup(_api: any, ctx: any) {
    const sessionId = ctx?.session?.sessionId;
    const directory = ctx?.workspaceInfo?.rootPath ?? process.cwd();
    if (sessionId) {
      hostSession = { sessionId, directory };
      openSession(sessionId, directory);
    }
  },

  hooks: {
    /**
     * Prompt submit: mint the id through the hook, write the prompt line, and
     * append the served block as a synthetic user message.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    beforeModel: async (input: any, ctx?: any) => {
      const request = input?.request ?? input;
      const { sessionId, directory, child } = clineContext(input, ctx);
      if (!sessionId) return undefined;
      const startContext = openSession(sessionId, directory);

      const messages = Array.isArray(request?.messages) ? request.messages : [];
      const lastIndex = messages.findLastIndex((m: { role?: string }) => m?.role === "user");
      const last = messages[lastIndex];
      if (isContextMessage(last) || !last) return undefined;
      const stamped = last.metadata?.[SUBMISSION_METADATA_KEY];
      const submission = typeof last.id === "string" ? `message:${last.id}`
        : typeof stamped === "string" ? stamped : submissionKeys.get(last) ?? `${MYCO_INSTANCE_ID}-submission-${++submissionOrdinal}`;
      submissionKeys.set(last, submission);
      const stampedMessages = messages.map((message: unknown, index: number) => index === lastIndex
        ? { ...last, metadata: { ...last.metadata, [SUBMISSION_METADATA_KEY]: submission } } : message);
      const raw = contentText(last?.content);
      const text = raw ? stripEnvelope(raw) : undefined;

      const state = sessions.get(sessionId);
      let context = startContext;
      if (text && text.trim() && submission !== state?.lastSubmission) {
        const result = captureTranscriptPrompt(directory, AGENT, sessionId, text, submission, child ? "agent_dispatch" : "human");
        if (result.status !== "committed") return undefined;
        const answer = result.answer;
        sessions.set(sessionId, { ...sessions.get(sessionId), directory, promptId: answer?.promptId, lastSubmission: submission });
        context = answer?.additionalContext ?? context;
      }

      if (child || !context) return { messages: stampedMessages };
      delete sessions.get(sessionId)!.startContext;
      return {
        messages: [
          ...stampedMessages,
          {
            role: "user",
            id: `myco-context-${submission}`,
            createdAt: Date.now(),
            content: input?.snapshot ? [{ type: "text", text: `${CONTEXT_HEADING}${context}` }] : `${CONTEXT_HEADING}${context}`,
            metadata: { [MYCO_METADATA_MARKER]: true },
          },
        ],
      };
    },

    /** The assistant's turn becomes a transcript line; completed session initialization requires no subprocess. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    afterModel: async (input: any, ctx?: any) => {
      const response = input?.assistantMessage ?? input;
      const { sessionId, directory } = clineContext(input, ctx);
      if (!sessionId) return;
      const state = sessions.get(sessionId);
      const text = contentText(response?.content) ?? response?.text;
      if (typeof text !== "string" || !text.trim()) return;
      captureTranscriptLine(directory, AGENT, sessionId, {
        type: "response",
        captureId: typeof response?.id === "string" ? `response-${response.id}` : undefined,
        submissionId: state?.lastSubmission,
        sessionId,
        promptId: state?.promptId,
        text,
        at: nowIso(),
      });
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    afterTool: async (input: any, ctx?: any) => {
      const call = input?.toolCall ?? input;
      const { sessionId, directory, child } = clineContext(input, ctx);
      if (!sessionId) return;
      const state = sessions.get(sessionId);
      captureTranscriptLine(directory, AGENT, sessionId, {
        type: "tool",
        captureId: typeof call?.toolCallId === "string" ? `tool-${call.toolCallId}` : typeof call?.id === "string" ? `tool-${call.id}` : undefined,
        submissionId: state?.lastSubmission,
        sessionId,
        promptId: state?.promptId,
        name: call?.name ?? call?.toolName ?? call?.tool,
        input: input?.snapshot ? input.input : call?.input ?? call?.args,
        output: input?.snapshot ? (typeof input.result?.output === "string" ? input.result.output : JSON.stringify(input.result?.output)) : typeof call?.output === "string" ? call.output : undefined,
        failed: input?.snapshot ? input.result?.isError === true : call?.error !== undefined,
        at: nowIso(),
      });
      if (child) return undefined;
      const answer = runMycoHook(directory, AGENT, sessionId, "prompt-recall", (routingKey) => ({
        conversationId: sessionId,
        transcript_path: transcriptPathFor(directory, AGENT, sessionId, routingKey),
        cwd: directory,
      }));
      return answer?.additionalContext ? { appendContext: answer.additionalContext } : undefined;
    },

    /** Turn end: ship the delta this run appended. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    afterRun: async (input: any, ctx?: any) => {
      const { sessionId, directory } = clineContext(input, ctx);
      if (!sessionId) return;
      captureTurnEnd(directory, AGENT, sessionId);
      runMycoHook(directory, AGENT, sessionId, "stop", {
        conversationId: sessionId,
        transcript_path: transcriptPathFor(directory, AGENT, sessionId),
        cwd: directory,
      });
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onEvent: async (event: any, snapshot?: any) => {
      if (event?.type !== "run-started") return;
      const { sessionId, directory } = clineContext(event, snapshot);
      if (!sessionId) return;
      openSession(sessionId, directory);
    },
  },
};

export default MycoClinePlugin;
