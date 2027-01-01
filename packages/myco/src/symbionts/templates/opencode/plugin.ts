/**
 * Myco plugin for opencode.
 *
 * opencode stores a session as one JSON file per message and per part, so
 * there is no append-only byte stream to ship a delta against. This plugin
 * writes one instead: every in-process event becomes a line in
 * `<MYCO_HOME>/member/transcripts/<routing-key>/opencode/<sessionId>.jsonl`, and the Myco
 * binary ships that transcript exactly as it ships Claude Code's or Codex's.
 *
 * The plugin makes no network call. It writes lines and it runs `myco hook
 * <verb>`; the binary owns the credential, the write-ahead spool, the
 * server-held offset and every refusal. With no binary installed the plugin is
 * inert and the harness is unaffected.
 *
 * Zero runtime dependencies: the opencode plugin API is duck-typed rather than
 * imported so the file loads in a clone with nothing installed.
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

const AGENT = "opencode";

/**
 * Marks a part this plugin injected. opencode replays injected parts through
 * `chat.message`, so without the marker our own context would be captured as
 * the user's next prompt.
 */
const MYCO_METADATA_MARKER = "myco";

/** Heading placed above injected context so the model sees a labelled block. */
const CONTEXT_HEADING = "## Myco - Project Context\n\n";

/** The prompt id the binary minted for the turn in flight, per session. */
const promptIds = new Map<string, string>();
const submissionIds = new Map<string, string>();
/** Sessions opened by this instance, including pending initialization. */
const openedSessions = new Set<string>();

function nowIso(): string {
  return new Date().toISOString();
}

function textOfParts(parts: Array<{ type?: string; text?: string; synthetic?: boolean; metadata?: Record<string, unknown> }>): string {
  return parts
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .filter((p) => p.synthetic !== true)
    .filter((p) => p.metadata?.[MYCO_METADATA_MARKER] !== true)
    .map((p) => p.text as string)
    .join("\n")
    .trim();
}

/**
 * Open a session: write the `session` record first — attribution reads the
 * working directory from the head of the file — then register and inject.
 */
function openSession(directory: string, sessionId: string): string | undefined {
  openedSessions.add(sessionId);
  return initializeTranscriptSession(directory, AGENT, sessionId).answer?.additionalContext;
}

/**
 * End a session this instance opened and give up its claim, so a new instance
 * resuming the session takes it at once.
 */
function endSession(directory: string, sessionId: string): void {
  openedSessions.delete(sessionId);
  promptIds.delete(sessionId);
  submissionIds.delete(sessionId);
  runMycoHook(directory, AGENT, sessionId, "session-end", {
    session_id: sessionId,
    transcript_path: transcriptPathFor(directory, AGENT, sessionId),
    cwd: directory,
  });
  releaseSessionClaim(AGENT, sessionId);
}

export const MycoPlugin = async ({
  client,
  directory,
  worktree,
}: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any;
  directory: string;
  worktree?: string;
}) => {
  const root = worktree ?? directory;

  /** Place a block in the session out of band, used at session start and resume. */
  const injectSynthetic = async (sessionId: string, text: string): Promise<void> => {
    try {
      await client.session.prompt({
        path: { id: sessionId },
        body: {
          parts: [{ type: "text", text, synthetic: true, metadata: { [MYCO_METADATA_MARKER]: true } }],
          noReply: true,
        },
      });
    } catch {
      // Injection is best effort; a session that refuses it still captures.
    }
  };

  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    event: async ({ event }: { event: any }) => {
      const type = event?.type;

      if (type === "session.created") {
        const sessionId = event?.properties?.info?.id;
        if (!sessionId) return;
        const context = openSession(root, sessionId);
        if (context) await injectSynthetic(sessionId, `${CONTEXT_HEADING}${context}`);
        return;
      }

      if (type === "session.idle") {
        const sessionId = event?.properties?.sessionID;
        if (!sessionId) return;
        captureTurnEnd(root, AGENT, sessionId);
        promptIds.delete(sessionId);
        submissionIds.delete(sessionId);
        runMycoHook(root, AGENT, sessionId, "stop", {
          session_id: sessionId,
          transcript_path: transcriptPathFor(root, AGENT, sessionId),
          cwd: root,
        });
        return;
      }

      if (type === "session.deleted") {
        const sessionId = event?.properties?.info?.id;
        if (sessionId) endSession(root, sessionId);
        return;
      }

      // The instance is going away and names no session: end every session it opened.
      if (type === "server.instance.disposed") {
        for (const sessionId of [...openedSessions]) endSession(root, sessionId);
      }
    },

    /**
     * An assistant text part, once opencode has finished it: the turn's
     * response line. `chat.message` carries only the user's message, so this is
     * the one place the assistant's words reach the plugin whole. The text is
     * read and left as it is.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    "experimental.text.complete": async (input: any, output: any) => {
      const sessionId = input?.sessionID;
      const text = typeof output?.text === "string" ? output.text.trim() : "";
      if (!sessionId || !text) return;
      captureTranscriptLine(root, AGENT, sessionId, {
        type: "response",
        submissionId: submissionIds.get(sessionId),
        sessionId,
        promptId: promptIds.get(sessionId),
        text,
        at: nowIso(),
      });
    },

    /**
     * A turn's user message: register the session if this is the first thing
     * seen, mint the prompt id through the hook, write the prompt line, and
     * push the served context onto this message's parts.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    "chat.message": async (_input: any, output: any) => {
      const sessionId = output?.message?.sessionID ?? output?.parts?.[0]?.sessionID;
      if (!sessionId) return;

      const parts = (output?.parts ?? []) as Array<{
        id?: string;
        messageID?: string;
        sessionID?: string;
        type?: string;
        text?: string;
        synthetic?: boolean;
        metadata?: Record<string, unknown>;
      }>;

      const text = textOfParts(parts);
      if (!text) return;

      const startContext = openSession(root, sessionId);
      if (startContext) await injectSynthetic(sessionId, `${CONTEXT_HEADING}${startContext}`);

      const submission = output?.message?.id ?? _input?.messageID;
      const result = captureTranscriptPrompt(root, AGENT, sessionId, text, submission);
      if (result.status !== "committed") return;
      const answer = result.answer;
      if (typeof submission === "string") submissionIds.set(sessionId, submission);
      else submissionIds.delete(sessionId);
      const promptId = answer?.promptId;
      if (promptId) promptIds.set(sessionId, promptId);
      else promptIds.delete(sessionId);

      const context = answer?.additionalContext;
      if (!context) return;
      // Mirror the user part's identity so opencode renders the block in place
      // rather than as a message of its own.
      const template = parts.find((p) => p?.type === "text");
      const idPrefix =
        typeof template?.id === "string" && template.id.includes("_")
          ? template.id.slice(0, template.id.indexOf("_") + 1)
          : "prt_";
      output.parts.push({
        id: `${idPrefix}myco${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`,
        ...(template?.messageID !== undefined ? { messageID: template.messageID } : {}),
        ...(template?.sessionID !== undefined ? { sessionID: template.sessionID } : {}),
        type: "text",
        text: `${CONTEXT_HEADING}${context}`,
        synthetic: true,
        metadata: { [MYCO_METADATA_MARKER]: true },
      });
    },

    /** A finished tool call becomes a transcript line; completed session initialization requires no subprocess. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    "tool.execute.after": async (input: any, output: any) => {
      const sessionId = input?.sessionID;
      if (!sessionId) return;
      captureTranscriptLine(root, AGENT, sessionId, {
        type: "tool",
        submissionId: submissionIds.get(sessionId),
        sessionId,
        promptId: promptIds.get(sessionId),
        name: input?.tool,
        input: input?.args,
        output: typeof output?.output === "string" ? output.output : undefined,
        failed: output?.error !== undefined,
        at: nowIso(),
      });
      if (typeof output?.output !== "string") return;
      const answer = runMycoHook(root, AGENT, sessionId, "prompt-recall", (routingKey) => ({
        session_id: sessionId,
        transcript_path: transcriptPathFor(root, AGENT, sessionId, routingKey),
        cwd: root,
      }));
      if (answer?.additionalContext) output.output += `\n\n${CONTEXT_HEADING}${answer.additionalContext}`;
    },

    /** Compaction drops the earlier turns, so the served block is placed again. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    "experimental.session.compacting": async (input: any, output: any) => {
      const sessionId = input?.sessionID;
      if (!sessionId) return;
      const answer = runMycoHook(root, AGENT, sessionId, "post-compact", {
        session_id: sessionId,
        transcript_path: transcriptPathFor(root, AGENT, sessionId),
        cwd: root,
      });
      if (answer?.additionalContext && Array.isArray(output?.context)) {
        output.context.push(`${CONTEXT_HEADING}${answer.additionalContext}`);
      }
    },
  };
};

export default MycoPlugin;
