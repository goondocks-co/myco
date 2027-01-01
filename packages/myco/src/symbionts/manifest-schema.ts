import { z } from 'zod';
import { assertRecordIdentityDeclaration, type RecordIdentityDeclaration } from '@goondocks/myco-shared/record-identity';
import { assertToolResultDeclaration, type ToolResultDeclaration } from '@goondocks/myco-shared/tool-result';
import { CompletedToolSchema, TranscriptEvidenceSchema } from '@goondocks/myco-shared/transcript-evidence';
import path from 'node:path';

import { CaptureRuleSchema } from '@goondocks/myco-shared/capture-rule-schema';
import { PROVIDER_SLOT_NAMES } from '@goondocks/myco-shared/provider-slots';
import { STEP_KINDS } from '@goondocks/myco-shared/worker-steps';
import { PATTERNED_DIAGNOSTIC_CODES } from '@goondocks/myco-shared/run-text';
import { DECLARABLE_SCHEMES, PROMPT_ID_SCHEMES, turnGrained, type PromptIdentityDeclaration, type PromptIdentityKind } from '@goondocks/myco-shared/prompt-identity';
export type { CaptureRule } from '@goondocks/myco-shared/capture-rule-schema';

/** Schema describing where user prompts live in an agent's transcript. */
const MatchExpressionSchema = z.object({
  /** Event's `type` field must equal this value. */
  type: z.string(),
  /** Event must have this dot-path field present and truthy. */
  hasField: z.string().optional(),
  /**
   * Dot-path → value pairs that must all match the event. Scalars are
   * compared with ===. Use for disambiguating sub-shapes (e.g. a Codex
   * `response_item` with `payload.role: "user"`).
   */
  fieldEquals: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  /**
   * Dot-path → value pairs that must all NOT match the event. Used to exclude
   * structurally-similar synthesized entries (e.g. Claude Code's `isMeta: true`
   * transcript entries for local-command caveats and skill injections) from
   * matching a shape meant for real user prompts.
   */
  fieldNotEquals: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
});

const PromptShapeSchema = z.object({
  /** Informational label used in audit logs. */
  name: z.string().optional(),
  match: MatchExpressionSchema,
  /**
   * Dot-path identifying the user-authored text. If the resolved value is
   * a string it is used as-is; if it's an array of typed blocks (the
   * Claude Code tool_result shape), the first `{type:"text"}` block's
   * `text` field is used.
   */
  textAt: z.string(),
  /**
   * How text is derived when the `textAt` value resolves to an ARRAY of
   * content blocks (strings always pass through unchanged):
   *
   *   first_text        — (default) the first `{type:"text"}` block's `text`
   *                       field. Matches the Claude Code typed-block shape.
   *   joined_text_parts — all text-bearing parts cleaned and joined via the
   *                       canonical Codex routine (`extractCodexPromptText`),
   *                       which strips `<image …>` wrapper tags. Required for
   *                       Codex multipart image prompts, where the user's
   *                       real text is the LAST part, not the first. `textAt`
   *                       must point at the content ARRAY itself.
   */
  textExtraction: z.enum(['first_text', 'joined_text_parts']).optional(),
  /**
   * Optional content-prefix guard. When set, the shape only matches when the
   * resolved `textAt` value starts with this literal. Use to disambiguate
   * entries that are STRUCTURALLY identical but semantically distinct — e.g.
   * Claude Code agent-team `<teammate-message …>` entries carry the exact same
   * top-level fields as the lead's own prompts and as `/exit` / `/model`
   * command artifacts (all gain `teamName` once a team exists in the session),
   * so the only reliable discriminator is the content itself. Evaluated after
   * the structural `match`, using the same string/typed-block resolution as
   * `textAt`.
   */
  textStartsWith: z.string().optional(),
  /**
   * Dot-path to a stable identifier for the prompt. Used to dedupe events
   * that appear more than once in the transcript (e.g. a `promptId` that
   * shows up on both the user prompt line and on tool_result entries for
   * the same turn).
   */
  dedupeBy: z.string().optional(),
});

const ResetBoundarySchema = z.object({
  match: MatchExpressionSchema,
  /**
   * Dot-path whose value change signals a new boundary. Useful for
   * events that fire throughout a turn but only mark a boundary when
   * a specific field (e.g. `payload.turn_id`) advances.
   */
  changeOn: z.string().optional(),
});

const CapturePromptsSchema = z.object({
  shapes: z.array(PromptShapeSchema).default([]),
  resetBoundaries: z.array(ResetBoundarySchema).default([]),
  /** Literal prefix that marks a user-initiated interrupt of the agent's turn. */
  interruptMarker: z.string().optional(),
});

export type PromptShape = z.infer<typeof PromptShapeSchema>;
export type ResetBoundary = z.infer<typeof ResetBoundarySchema>;
export type CapturePrompts = z.infer<typeof CapturePromptsSchema>;
export type MatchExpression = z.infer<typeof MatchExpressionSchema>;

/**
 * How this agent lays its transcripts out on disk.
 *
 * `hookFields.transcriptPath` only names the hook-payload field carrying a
 * path, so a transcript is discoverable only once a hook fires for it. This
 * block is the disk-side counterpart — the same role `planDirs` plays for
 * plans — letting a reader enumerate transcripts the hooks never reported.
 *
 * One template language covers every layout in use: a per-session file under a
 * project slug, a date-sharded rollout name, a per-session directory with the
 * transcript inside. Expressing all of them as path patterns rather than
 * discrete layout kinds keeps a single resolver serving both directions —
 * substitute `{sessionId}` to look one up, capture it to enumerate them all —
 * so lookup and enumeration cannot drift apart.
 */
export const TranscriptDiscoverySchema = z.object({
  /**
   * Directory roots to search, `~` expanded. More than one when an agent
   * splits transcripts across surfaces (Antigravity's cli/ide/default).
   */
  roots: z.array(z.string()).min(1),
  /**
   * Path templates relative to each root, tried in order; first match wins.
   *
   * Two placeholders, which is all six agents' layouts need:
   *   `{sessionId}` — the session id, wherever it appears in the path
   *   `*`           — exactly one path segment (project slug, date shard)
   *
   * The same template serves both directions: substitute `{sessionId}` to
   * look a known session up, or turn it into a capture group to enumerate
   * every transcript on disk. Keeping one template for both is what stops
   * the lookup and enumeration paths from drifting apart.
   */
  patterns: z.array(z.string()).min(1),
  /**
   * Regex fragment constraining what `{sessionId}` may match, default
   * `[^/]+`. Required whenever a `*` sits next to `{sessionId}` with only a
   * separator between them, because the split is otherwise ambiguous: in
   * `rollout-*-{sessionId}.jsonl` no greediness rule recovers the right
   * boundary from `rollout-2025-11-23T08-39-26-<uuid>.jsonl` — both halves
   * are dash-delimited. Declaring the id's shape resolves it exactly.
   */
  sessionIdPattern: z.string().optional(),
  liveOnly: z.boolean().optional(),
  /**
   * Dot-path to the working directory recorded inside the transcript, used to
   * attribute a transcript found on disk to a project.
   *
   * Absent means this agent's transcripts carry no project hint. A reader must
   * then treat its orphan transcripts as unattributable and report the reduced
   * coverage, rather than assuming they belong to the project being audited.
   */
  transcriptCwdPath: z.string().optional(),
  /**
   * Dot-path to the repository remote recorded inside the transcript, used to
   * attribute a transcript whose working directory no longer exists — a
   * removed worktree — to the checkout that has the same remote.
   *
   * Absent means the format records no remote, and such a transcript is
   * attributed by its working directory alone.
   */
  transcriptRepositoryPath: z.string().optional(),
  /**
   * Who prunes this store.
   *
   * `harness` — the agent writes and ages its own transcripts, and Myco only
   * reads them. `member` — Myco's plugin writes the transcript and Myco's
   * retention pass deletes it, so the importable history reaches back only as
   * far as the member's window rather than the agent's.
   *
   * Read as a safety boundary: nothing in the member may delete a store
   * declared `harness`, because those bytes are the user's own history and
   * losing them is not recoverable.
   */
  retention: z.enum(['harness', 'member']).default('harness'),
}).strict();

export type TranscriptDiscovery = z.infer<typeof TranscriptDiscoverySchema>;

const CaptureManifestSchema = z.object({
  transcriptEvidence: TranscriptEvidenceSchema.optional(),
  scriptTools: z.array(z.string().min(1)).optional(),
  completedTools: z.array(CompletedToolSchema).optional(),
  /** The tools that run a command line, and the argument that holds it. */
  commandTools: z.array(z.object({ tool: z.string().min(1), field: z.string().min(1) }).strict()).optional(),
  planDirs: z.array(z.string()).default([]),
  planTags: z.array(z.string()).default([]),
  rules: z.array(CaptureRuleSchema).default([]),
  /** Envelope tags used only to present stored prompts, without changing capture rules. */
  displayEnvelopeTags: z.array(z.string().regex(/^[\w-]+$/)).default([]),
  /**
   * Tags of system-notification envelopes. `origin.kind` is the tag; `turnOrigin`
   * is the tag with hyphens written as underscores. A prompt that is only one
   * such envelope is not injected. Absent means this harness declares none.
   */
  notificationEnvelopes: z.array(z.string().regex(/^[\w-]+$/)).optional(),
  /**
   * What a notification envelope says, recorded on its prompt at capture as structured fields. `line` names the child
   * element whose text `pattern` reads; the pattern's named groups `description` (required) and `exitCode` (optional)
   * become the notice's fields, and `kind` names what finished. A prompt no declaration matches records no notice.
   */
  notificationNotices: z.array(z.object({
    envelope: z.string().regex(/^[\w-]+$/),
    line: z.string().regex(/^[\w-]+$/),
    kind: z.enum(['background_command']),
    pattern: z.string().refine((source) => { try { return new RegExp(source).source.includes('(?<description>'); } catch { return false; } },
      'pattern must compile and name a description group'),
  })).optional(),
  /** Whether transcript ordering instants are recorded by the harness or synthesized by the parser. */
  transcriptTimestamps: z.enum(['recorded', 'synthetic']).default('recorded'),
  prompts: CapturePromptsSchema.optional(),
  /**
   * Absent means this agent's on-disk layout is undeclared: readers fall back
   * to whatever `sessions.transcript_path` recorded and must report the
   * reduced coverage rather than treating the result as complete.
   */
  transcriptDiscovery: TranscriptDiscoverySchema.optional(),
  /**
   * Where this agent writes the transcripts of the subagents a session
   * delegates to, as a glob relative to the directory holding the session's
   * own transcript. `{sessionId}` is substituted; `*` matches one path
   * segment. The turn-end hooks ship every file it matches as a transcript of
   * its own under the session, with role `subagent`. Absent means the agent
   * keeps no sibling transcripts, or keeps them where nothing can find them.
   */
  subagentTranscripts: z.string().optional(),
  /**
   * How this agent writes its transcript files. `appended`: bytes once written stay. `rewritten`: each step replaces
   * the whole file, and only its last line may still change. A new inode is then the same transcript while its start
   * holds what was sent, and the last line waits until another follows it or its turn, subagent or session ends.
   */
  transcriptWrites: z.enum(['appended', 'rewritten']).default('appended'),
  /**
   * Dot-path (relative to the transcript's session_meta payload, the same
   * object `transcript_meta_field_exists` reads) to the sub-agent's PARENT
   * thread/session id. Present only on transcripts spawned as a sub-agent
   * thread. Absent (or resolving to a falsy/non-string value) means either
   * this agent has no sub-agent concept or this particular transcript is a
   * top-level session, not a spawned thread.
   */
  subagentParentPath: z.string().optional(),
  /**
   * Dot-path to the sub-agent thread's OWN stable id, distinct from the
   * daemon's internal session id. Used to correlate the same sub-agent
   * thread across re-mines of the same transcript.
   */
  subagentThreadIdPath: z.string().optional(),
  /**
   * Dot-path to the OBJECT that carries the sub-agent's human-friendly
   * label fields (e.g. Codex's `thread_spawn` object, which carries
   * `agent_nickname` and `agent_path`). The resolver derives the label as
   * `agent_nickname` when non-empty, else the last `/`-separated segment
   * of `agent_path`. A single dot-path can't express that fallback, so the
   * manifest declares only the OBJECT location and the derivation rule
   * lives in code (`resolveSubagentThread`) — keeping the manifest
   * agent-agnostic while the code stays shape-agnostic.
   */
  subagentLabelPath: z.string().optional(),
  /**
   * The harness writes its prompts to its transcript and to no hook: the hook that starts an invocation asks the
   * member helper to read them from the transcript (`member/transcript-prompts.ts`), with this harness's parser.
   */
  promptsFromTranscript: z.boolean().optional(),
  /**
   * The session-start hook payload of a session that continues one compacted: the start is a compaction's when the
   * payload's `field` equals `equals` (`member/compaction.ts`).
   */
  compactionStart: z.object({ field: z.string().min(1), equals: z.string() }).strict().optional(),
  /**
   * A capture rule any manifest scopes `any_agent` also applies to this harness's hooks, as well as to its own
   * harness's: Codex's drop of a session with no transcript, say, applies to this harness's sessions too. Exactly one
   * manifest declares it (codegen refuses none or two).
   */
  anyAgentRules: z.boolean().optional(),
});

const RegistrationSchema = z.object({
  hooksTarget: z.string().optional(),
  /** Repository-relative member hook path recognized by read-only leftover-entry diagnostics. */
  memberHooksTarget: z.string().optional(),
  /** Root key holding the event map in the harness's JSON hooks file. */
  hooksRootKey: z.string().min(1).optional(),
  /** Capture limits shown alongside a connected harness in doctor. */
  memberCaptureLimits: z.string().max(300).optional(),
  /**
   * A line `myco member provision` prints after writing this symbiont's member
   * surface, for a step only the user can take in the agent (e.g. trusting
   * the project so the agent loads it).
   */
  memberProvisionNote: z.string().optional(),
  /** The action a changed global hook file requires before this harness will run it. */
  memberHookTrustAction: z.string().max(240).optional(),
  /** A folder needs trust even on first setup. */
  memberHookTrustScope: z.enum(['folder', 'hooks']).optional(),
  /**
   * Absolute path (with `~` expansion) where Myco writes hook config when
   * installing under global scope. May point at a file the agent shares with
   * user content (e.g. `~/.claude/settings.json`) — settings-merge.ts owns
   * surgical, marker-bounded replacement of Myco's block. `null` declares that
   * the symbiont does not expose a global hook surface.
   */
  globalHooksTarget: z.string().nullable().optional(),
  /**
   * Absolute path(s) (with `~` expansion) where Myco writes MCP server
   * entries when installing under global scope. May share a file with hook
   * config (e.g. Codex's `~/.codex/config.toml`). `null` declares no global
   * MCP support (e.g. Pi, whose tools are wired via the extension itself).
   *
   * Accepts three shapes:
   *   - A single string: the common case (one MCP file per agent).
   *   - An array of strings: one agent, multiple surfaces with identical
   *     JSON shape (e.g. two MCP files that both use `mcpServers` as the
   *     top-level key).
   *   - An array of objects with `{ path, serversKey? }`: per-target
   *     server-key override. Required when surfaces of the same agent
   *     diverge on top-level key — Copilot is the canonical case: the
   *     terminal `copilot` CLI reads `~/.copilot/mcp-config.json` keyed
   *     under `mcpServers`, while the VS Code Copilot extension reads
   *     `~/Library/Application Support/Code/User/mcp.json` keyed under
   *     `servers`. The installer threads each target's `serversKey`
   *     into the JSON write so each surface gets the shape it expects.
   *
   * The schema normalizes every form into
   * `Array<{ path: string; serversKey?: string }> | null` so the
   * installer always iterates a uniform shape — single-target manifests
   * don't change behavior, and string entries inside an array inherit
   * `manifest.registration.mcpServersKey` at install time.
   */
  globalMcpTarget: z
    .union([
      z.string(),
      z.array(
        z.union([
          z.string(),
          z.object({
            path: z.string(),
            serversKey: z.string().optional(),
          }),
        ]),
      ).min(1),
    ])
    .nullable()
    .optional()
    .transform((value) => {
      if (value == null) return value;
      if (typeof value === 'string') return [{ path: value }];
      return value.map((entry) =>
        typeof entry === 'string' ? { path: entry } : entry,
      );
    }),
  /**
   * Absolute path (with `~` expansion) where Myco symlinks Myco-shipped
   * skills under global scope. Symlinks point back into the Myco install so
   * auto-update rewrites pick up new content. `null` declares no global
   * skills surface.
   */
  globalSkillsTarget: z.string().nullable().optional(),
  /**
   * Legacy global skill dirs for this agent — locations from before its
   * `globalSkillsTarget` moved (e.g. consolidating on the `~/.agents/skills`
   * cross-agent standard). Each entry is swept of Myco's own package-skill
   * symlinks on detection so stale/dangling links don't linger after a target
   * migration. Declarative + co-located: when an agent later adopts a new
   * standard dir, flip `globalSkillsTarget` and append the outgoing one here — no
   * separate legacy list in code. Only Myco-named symlinks are removed; real
   * user content and other sources' skills are untouched.
   */
  retiredGlobalSkillsTargets: z.array(z.string()).optional(),
  /** Global settings file; null or absent disables settings installation. */
  globalSettingsTarget: z.string().nullable().optional(),
  /** The agent schema accepts hooks and settings in the same file. */
  hooksContainSettings: z.boolean().optional(),
  /** Exact obsolete root settings values removed from a hooks-only file. */
  retiredHookSettings: z.record(z.string(), z.unknown()).optional(),
  /**
   * Project-relative path of the agent's plugin-bundle manifest. Plugin-
   * file symbionts (Antigravity) require a bundle manifest at the root
   * of their plugin directory — without it, the agent's plugin loader
   * doesn't discover the bundle. The file is owned by Myco and copied
   * verbatim from `templates/<symbiont>/plugin.json`. `null`/absent
   * declares no bundle-manifest requirement (every JSON-merge symbiont).
   */
  pluginManifestTarget: z.string().nullable().optional(),
  /**
   * Absolute path (with `~` expansion) for the plugin-bundle manifest
   * under global scope. Mirrors `pluginManifestTarget` but at the user
   * home location. Plugin-file symbionts that install globally write
   * the bundle manifest here so the agent's user-home plugin discovery
   * sees the Myco bundle as a complete plugin.
   */
  globalPluginManifestTarget: z.string().nullable().optional(),
  /**
   * Format of the hooks target.
   * - 'json' (default): hooks template is merged into a JSON settings file.
   * - 'plugin-file': the hooks template is a verbatim file (e.g., an opencode TS plugin)
   *   copied to hooksTarget without JSON parsing. Used for agents with plugin-based hook
   *   systems rather than JSON hook entries.
   */
  hooksFormat: z.enum(['json', 'plugin-file']).default('json'),
  /**
   * For `hooksFormat: 'plugin-file'`, the basename of the template file
   * under `packages/myco/src/symbionts/templates/<symbiont>/`. Defaults to
   * `plugin.ts` (the opencode/pi convention). Antigravity ships a verbatim
   * `hooks.json` inside its plugin bundle and overrides this field.
   */
  hooksTemplateFile: z.string().optional(),
  /** Top-level `version` integer written alongside the `hooks` object. */
  hooksConfigVersion: z.number().optional(),
  /**
   * The hooks file is Myco's own: Myco creates it and no one else writes it. Leaving removes the file once no hook
   * remains. Without this, a file is the person's and keeps its `version` when Myco's hooks are taken out.
   */
  hooksFileOwned: z.boolean().optional(),
  /**
   * Hook stdout contract. `plain-text` writes `additionalContext` verbatim;
   * `json` emits a flat object with semantic HookResponse fields renamed
   * via `fieldNames` (unmapped fields are dropped).
   */
  hookResponse: z.object({
    // `antigravity-inject-steps` selects a per-event serializer that
    // wraps additionalContext in Antigravity's required shape
    // (`{ injectSteps: [{ ephemeralMessage }] }` for PreInvocation/
    // PostInvocation, `{}` for PostToolUse, `{ decision }` for Stop).
    // Distinct from `json` because the field-name mapping isn't a flat
    // rename — it's a structural wrap.
    format: z.enum(['plain-text', 'json', 'antigravity-inject-steps']),
    fieldNames: z.record(z.string(), z.string()).optional(),
    /**
     * How an event's answer is shaped where the harness departs from the `hookSpecificOutput` envelope: `flat` writes
     * `{ additionalContext }` at the top level.
     */
    shapes: z.object({ SubagentStart: z.enum(['hookSpecificOutput', 'flat']), PostToolUse: z.enum(['hookSpecificOutput', 'flat', 'both']), PostToolUseFailure: z.enum(['hookSpecificOutput', 'flat', 'both']) }).partial().strict().optional(),
  }).optional(),
  /**
   * Optional file path for a plugin deps package.json. When set, the installer writes
   * a package.json declaring the plugin SDK dependency so the agent's package manager
   * (e.g., opencode's Bun) can install it at startup. Preserved on uninstall so
   * contributors can keep their own deps.
   */
  pluginPackageTarget: z.string().optional(),
  mcpTarget: z.string().optional(),
  mcpFormat: z.enum(['json', 'toml']).default('json'),
  /**
   * JSON key under which MCP server entries are stored in the MCP config file.
   * Defaults to 'mcpServers' (used by Claude Code, Cursor, etc.). opencode uses 'mcp'.
   */
  mcpServersKey: z.string().default('mcpServers'),
  /**
   * Key under which this host takes a command that prints an HTTP MCP
   * server's request headers (Codex `http_headers_helper`). When set, the
   * member MCP entry is the Deployment's remote HTTP `/mcp` with that command
   * supplying the member credential's headers, rather than a stdio launcher.
   */
  memberMcpHeadersHelperKey: z.string().optional(),
  /** Multi-Deployment member context supplied by this host's MCP configuration. */
  memberMcpRouting: z.enum(['private-projects', 'session-cwd', 'client-roots']).optional(),
  /** Whether this client is known to advertise MCP roots. */
  memberMcpClientRoots: z.boolean().optional(),
  memberMcpReconnectNotice: z.string().optional(),
  skillsTarget: z.string().optional(),
  /**
   * Legacy project-local skill dirs for this agent — locations from before its
   * `skillsTarget` moved (e.g. consolidating on the `.agents/skills` cross-agent
   * standard). Project-scope analog of `retiredGlobalSkillsTargets`: the
   * per-project skill-symlink reconcile sweeps Myco's own skill symlinks out of
   * each retired dir so stale links don't linger after a target migration. Only
   * Myco-owned symlinks (resolving under the canonical `.agents/skills/`) are
   * removed; real user content and user-added skills are untouched.
   */
  retiredSkillsTargets: z.array(z.string()).optional(),
  settingsTarget: z.string().nullable().optional(),
  /** Format of the settings file. TOML-format agents (e.g., Codex) emit top-level template keys as TOML sections. */
  settingsFormat: z.enum(['json', 'toml']).default('json'),
  /** Instruction file that stubs out to AGENTS.md. Only for agents that don't read AGENTS.md natively. */
  instructionsFile: z.string().optional(),
}).strict().superRefine((registration, ctx) => {
  if (registration.hooksContainSettings) return;
  for (const [settings, hooks, field] of [
    [registration.settingsTarget, registration.hooksTarget, 'settingsTarget'],
    [registration.globalSettingsTarget, registration.globalHooksTarget, 'globalSettingsTarget'],
  ] as const) {
    if (settings != null && hooks != null && path.normalize(settings) === path.normalize(hooks)) {
      ctx.addIssue({ code: 'custom', path: [field], message: 'Shared hooks and settings files require hooksContainSettings: true' });
    }
  }
});

/**
 * Declarative description of a tool call that performs a file read, used by
 * Canopy's PreToolUse hook to recognize reads across heterogeneous agent tool
 * surfaces. Two variants:
 *
 *  - structured: the path lives at a top-level field on `tool_input` (e.g.
 *    Claude Code's `Read` tool puts the absolute path at `tool_input.file_path`).
 *  - shell-arg: the path is embedded in a shell command string and must be
 *    extracted via shlex; the entry's `readCommands` allowlist names the
 *    commands whose first non-flag argument is a path (e.g. Codex's `Bash`
 *    with `cat`, `head`, `tail`).
 *  - patch: the path is embedded in an apply_patch envelope string
 *    (`*** Begin Patch` … `*** End Patch`); the resolver scans the file
 *    headers (`*** Add File:` / `*** Update File:` / `*** Delete File:`)
 *    and returns the first one. Codex carries the envelope on `command`,
 *    opencode on `patchText`.
 *
 * `pathKind` is reserved for future image/URL support and defaults to `'file'`.
 */
const CanopyReadToolStructured = z.strictObject({
  tool: z.string().min(1),
  pathField: z.string().min(1),
  pathKind: z.literal('file').default('file'),
  /**
   * True when this tool call MUTATES the file at the extracted path
   * (Write/Edit-class tools). Canopy's scanner keys single-file rescans on
   * this flag so index freshness follows captured work for every agent's
   * own mutation vocabulary — pi's lowercase `edit`, codex's `apply_patch`
   * — instead of a hardcoded Claude Code tool list. Meaningful only on
   * `pathBearingTools` entries; never set it on read/shell-arg entries.
   */
  mutates: z.boolean().default(false),
});

const CanopyReadToolShellArg = z.strictObject({
  tool: z.string().min(1),
  pathField: z.string().min(1),
  extract: z.literal('shell-arg'),
  readCommands: z.array(z.string().min(1)).min(1),
  /** See CanopyReadToolStructured.mutates. Shell-arg entries are read-side; this exists for shape parity and must stay false. */
  mutates: z.boolean().default(false),
});

const CanopyReadToolPatch = z.strictObject({
  tool: z.string().min(1),
  /** Empty selects the entire input when the tool takes a raw patch. */
  pathField: z.string(),
  extract: z.literal('patch'),
  /** See CanopyReadToolStructured.mutates. Patch envelopes are file mutations (codex/opencode `apply_patch`). */
  mutates: z.boolean().default(false),
});

const CanopyReadToolSchema = z.union([
  // More-specific first — z.union picks the first matching variant.
  CanopyReadToolShellArg,
  CanopyReadToolPatch,
  CanopyReadToolStructured,
]);

/**
 * Optional capability flags that gate Myco features per symbiont. All
 * capabilities default to `false` when the field is absent so adding a new
 * capability never silently activates it for existing symbionts.
 */
const CapabilitiesSchema = z.object({
  /**
   * Whether this symbiont can carry context injected from a PreToolUse hook
   * response. Claude Code supports this via hookSpecificOutput.additionalContext;
   * other symbionts flip this on as their hook surfaces mature.
   */
  preToolUseInjection: z.boolean().default(false),
  /**
   * Whether this symbiont's hook template wires a session-start hook that
   * fetches Cortex context. Source of truth for the inline-vs-session-start
   * delivery decision in `cortex-brief.ts`. The legacy template-scan in
   * `injection-support.ts` is retained as a drift check.
   */
  sessionStartInjection: z.boolean().default(false),
  sessionStartOnce: z.boolean().default(false),
  /**
   * Whether this symbiont has a subagent-start lifecycle hook whose
   * response can place model-visible context into the child agent before
   * its first prompt. This is distinct from merely observing or gating
   * subagent lifecycle events.
   */
  subagentStartInjection: z.boolean().default(false),
  /**
   * Whether a post-tool-use hook response places model-visible context in
   * front of this symbiont. The one injection point for a harness whose
   * prompt hook can only block, so its session block has a second chance to
   * land after a session start the Deployment could not answer.
   */
  postToolUseInjection: z.boolean().default(false),
  /** Whether a tool hook can render recall held by the prompt hook. */
  promptRecallToolDelivery: z.boolean().default(false),
  /** Whether prompt-hook stdout reaches the model. False retains recall for a tool hook, if available. */
  promptSubmitInjection: z.boolean().default(true),
  /**
   * Which side writes this symbiont's turn rows.
   *
   *  - 'hook' (default): the prompt-submit hook ships the `prompt` event and
   *    the tool, response and subagent hooks ship rows keyed to the id it
   *    minted. The Deployment parses no transcript for this symbiont.
   *  - 'transcript': the Deployment's parser for this symbiont is the only
   *    writer of its prompts and responses. Tool and delegation capture use
   *    their own producer declarations. The hooks register the session, ship the transcript delta and plan files,
   *    and inject; the prompt hook still mints an id and returns it for a
   *    runtime that stamps its own transcript lines.
   *
   * Declaring 'hook' where the transcript is also parsed writes each turn
   * twice: the hook's id is minted per invocation and the parse derives its
   * own, so the two never meet on the raw insert and only the projection key
   * hides the second write. Keep this
   * equal to the presence of a server parser.
   */
  turnRowSource: z.enum(['hook', 'transcript']).default('hook'),
  /** Delegation starts use this producer where the transcript does not carry them. */
  subagentRowSource: z.enum(['hook', 'transcript']).optional(),
  /**
   * What this symbiont's transcript carries, as the Deployment's parser
   * declares it. `no_tool_results` names a format with no tool calls in it,
   * so a transcript-first symbiont with that fidelity still ships `tool.use`
   * and `tool.failure` from its post-tool-use hooks: silencing them would lose
   * the rows rather than de-duplicate them. Keep it equal to the parser.
   */
  transcriptFidelity: z.enum(['full', 'no_tool_results']).default('full'),
  /**
   * Declarations of tool calls that Canopy should treat as file reads. The
   * PreToolUse resolver consults this list to decide whether to inject context
   * for a given tool call and where the path lives. See `CanopyReadToolSchema`.
   */
  canopyReadTools: z.array(CanopyReadToolSchema).default([]),
  /**
   * Declarations of tool calls that carry a file path on `tool_input`. Broader
   * superset of `canopyReadTools` — used by capture (PostToolUse activity
   * insert) to populate `activities.file_path` for write-side tools too
   * (Write, Edit, MultiEdit), so the FTS index and per-activity file column
   * stay accurate. Reuses the same entry shape (structured / shell-arg).
   *
   * Every `canopyReadTools` entry SHOULD also appear here — a refine() on the
   * outer manifest verifies the invariant: if `canopyReadTools` is non-empty,
   * `pathBearingTools` must be non-empty too.
   */
  pathBearingTools: z.array(CanopyReadToolSchema).default([]),
}).strict().default(() => ({
  preToolUseInjection: false,
  sessionStartInjection: false,
  sessionStartOnce: false,
  subagentStartInjection: false,
  postToolUseInjection: false,
  promptRecallToolDelivery: false,
  promptSubmitInjection: true,
  turnRowSource: 'hook' as const,
  transcriptFidelity: 'full' as const,
  canopyReadTools: [],
  pathBearingTools: [],
}));

/**
 * Phases a stop-style hook event can carry data for. Manifests declare
 * which phases each agent event covers so the daemon's stop dispatcher
 * runs only the work that has data to act on.
 *
 *   response   — inline assistant response text + per-turn close-out
 *                (set response_summary on the latest batch, close open
 *                batches, set title from first prompt if missing)
 *   transcript — transcript file finalized; mine it for turns, reconcile
 *                batch kinds, populate batch responses, extract plan
 *                tags, capture images, materialize canopy aggregates
 *
 * Single-phase symbionts (Claude Code, Codex, Copilot) declare both
 * phases on their `Stop` event — the daemon runs both in sequence in
 * one invocation, matching pre-refactor behavior. Multi-phase symbionts
 * (Windsurf) declare one phase per event; each event fires its own
 * stop hook and the dispatcher runs only that phase's work, leaving
 * the other phase's processing to its own event.
 */
const StopPhaseSchema = z.enum(['response', 'transcript']);

const HookEventDeclarationSchema = z.object({
  /**
   * Lifecycle phases this event carries data for. The daemon's stop
   * dispatcher reads this list to decide which phase processors to
   * invoke for a given (symbiont, event_name) pair. Empty list means
   * the event is observed but contributes to no stop phase.
   */
  phases: z.array(StopPhaseSchema).default([]),
});

const HooksManifestSchema = z.record(z.string(), HookEventDeclarationSchema).default({});

export type StopPhase = z.infer<typeof StopPhaseSchema>;
export type HookEventDeclaration = z.infer<typeof HookEventDeclarationSchema>;
export type HooksManifest = z.infer<typeof HooksManifestSchema>;

const ReasoningTiersOf = <T extends z.ZodTypeAny>(value: T) => z.object({ low: value, default: value, high: value }).strict();

const Strings = z.array(z.string().min(1));

/**
 * A dotted path into a JSON value: `a.b` reads key `b` of key `a`, and `a[].b` reads `b` of every entry of the list
 * at `a`.
 */
const JsonPath = z.string().regex(/^[A-Za-z_$][\w$-]*(?:\[\])?(?:\.[A-Za-z_$][\w$-]*(?:\[\])?)*$/);

/** Which field of a listed entry holds each fact a catalog keeps of a model; only `id` is required. */
const CatalogFieldsSchema = z.object({
  id: JsonPath,
  label: JsonPath.optional(),
  isDefault: JsonPath.optional(),
  resolvesTo: JsonPath.optional(),
  upgrade: JsonPath.optional(),
  efforts: JsonPath.optional(),
}).strict();

/**
 * How a worker lists the models the harness can run, read by one path for every harness (`runner/models.ts`).
 *
 * - `command`: the binary run with `args`, each line of its output one model id (`format: lines`); `provider:
 *   id-prefix` names each model's provider as the text before the first `/` of its id.
 * - `exchange`: the binary run with `args`, sent each message of `send` as one JSON line on its standard input; the
 *   first JSON line it writes that holds every value `answer.where` names is the answer, and `answer.list` is where in
 *   it the models are, each read through `fields`. Where `page` is declared, an answer whose `page.cursor` holds a
 *   value is followed by the last message of `send` again with that value at `page.param`, page by page.
 *
 * A listing is started under the environment its driver starts a run under, on the machine's own login.
 */
const ModelListingSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('command'),
    args: Strings,
    format: z.literal('lines'),
    provider: z.literal('id-prefix').optional(),
  }).strict(),
  z.object({
    kind: z.literal('exchange'),
    args: Strings,
    send: z.array(z.record(z.string(), z.unknown())).min(1),
    answer: z.object({ where: z.record(JsonPath, z.union([z.string(), z.number()])), list: JsonPath }).strict(),
    page: z.object({ cursor: JsonPath, param: JsonPath }).strict().optional(),
    fields: CatalogFieldsSchema,
    provider: z.literal('id-prefix').optional(),
  }).strict(),
]);

/**
 * How one of the harness's calls reads as a step of a run's step log (`runner/steps.ts`): the call it matches — by
 * the tool's exact name, a prefix of it, or the harness's own classification of the call — the step's kind, and the
 * fields of the call's input its target is read from, in order, the first holding text winning. A field is a dotted
 * path into the input, `changes.0.path` reaching into a list.
 */
const StepRuleSchema = z.object({
  tool: z.string().min(1).optional(),
  toolPrefix: z.string().min(1).optional(),
  category: z.string().min(1).optional(),
  kind: z.enum(STEP_KINDS),
  target: Strings,
  /** What the call did, in a reader's words, for a call its kind and target do not say: "Looked up a tool". */
  words: z.string().min(1).optional(),
}).strict().refine((rule) => [rule.tool, rule.toolPrefix, rule.category].filter((match) => match !== undefined).length === 1, {
  message: 'a step rule matches by exactly one of tool, toolPrefix and category',
});

/**
 * How a worker runs the harness: what it launches, where its login is, how a run is kept apart from the machine's own
 * use, whether its shell reaches the run's git through the worker's shim, how the tier's model reaches it, how its
 * calls read as a run's steps, and how a run's usage is read back. How it is held to a run's grant is the shared `asking` beside it. `runner/harnesses.ts` holds the
 * types each mirrors, and reads the generated table typed by them.
 */
const RunnerWorkerSchema = z.object({
  /** The step that signs the agent in on a runner; `{runner}` stands for the runner's name, or "this runner" where it is not known. */
  signInHint: z.object({ default: z.string().min(1).max(512), darwin: z.string().min(1).max(512).optional() }).strict(),
  retryFirstLoginMissing: z.boolean().optional(),
  /** What to look for on PATH. */
  binary: z.string().min(1),
  /** Machine variables a run and a login probe never inherit: a name, or every name a prefix ending in `*` opens. */
  omitInherited: Strings.optional(),
  /**
   * What keeps the person's own sign-in and provider out of a start that names a login other than the machine's:
   * variables it does not inherit (a name, a prefix ending in `*` or an ending opening with `*`), variables it is
   * given, folders of its own by the variable that names each, and settings that outrank any other it reads.
   */
  namedLogin: z.object({
    omitInherited: Strings,
    env: z.record(z.string(), z.string()).optional(),
    folders: z.record(z.string(), z.string().regex(/^[a-z]+$/)).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  }).strict().optional(),
  launch: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('native') }).strict(),
    z.object({ kind: z.literal('subcommand'), args: Strings }).strict(),
    z.object({ kind: z.literal('sidecar'), binary: z.string().min(1) }).strict(),
  ]),
  /** Where the harness keeps its login: a file or a command that answers. A file marked `oneAtATime` is used by one process of a machine's at a time. */
  login: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('file'), path: z.string().min(1), requires: Strings, oneAtATime: z.boolean().optional() }).strict(),
    z.object({ kind: z.literal('command'), args: Strings }).strict(),
  ]),
  isolation: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('flag'), args: Strings }).strict(),
    z.object({ kind: z.literal('home'), env: z.string().min(1) }).strict(),
    z.object({ kind: z.literal('additive') }).strict(),
  ]),
  /** The files of a run's own configuration directory that can hold a credential, deleted first when the run ends. */
  runHomeFiles: Strings.optional(),
  sourceGit: z.enum(['shim', 'none']),
  /** How the tier's model reaches the harness: a flag, its run configuration, or not at all. */
  modelSetting: z.enum(['flag', 'config', 'none']),
  /** How a worker lists the models the harness can run, for Settings; absent where it lists none. */
  models: ModelListingSchema.optional(),
  /** How each of its calls reads as a step; a call no rule matches is a step of kind `tool` with no target. */
  steps: z.array(StepRuleSchema).min(1),
  /**
   * What a step names its call by: the harness's tool name (`name`), or the harness's own category of the call
   * (`category`) for a harness whose call names are free text a person or a model wrote. A name that is not an
   * identifier is never kept either way.
   */
  stepTool: z.enum(['name', 'category']),
  /**
   * The shapes of the stream records its driver does not read that never carry a call: a record of one is not counted
   * as unrecognized, so that count is only of records that might have held a step and could not be read.
   */
  notSteps: z.array(z.string().min(1)),
  /**
   * How a call of its own protocol names one of the tools Myco's server lists for the run, for a harness whose calls
   * a rule cannot match by name: each of `names`, with `{tool}` standing for the tool, compared whole with the call's
   * name; or the call's input naming Myco's server in `input.server` and the tool in `input.tool`. A call so named is a
   * call to Myco (`mcp__myco__<tool>`), for its step and for its grant alike.
   */
  mycoCalls: z.object({
    names: Strings,
    input: z.object({ server: z.string().min(1), tool: z.string().min(1) }).strict().optional(),
  }).strict().optional(),
  accounting: z.object({
    /** Where its usage is read: a protocol agent's under its answer's `usage` (`acp-session`). */
    reported: z.enum(['claude-stream', 'codex-session', 'acp-session']),
    modelSources: Strings,
    launchFallback: z.enum(['none', 'resolved-config']),
    primarySources: Strings.optional(),
    modelVariants: z.array(z.object({ suffix: z.string().min(1), context: z.literal('1m') }).strict()).optional(),
    zeroDollars: z.enum(['reported', 'unavailable']).optional(),
    provider: z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('environment'), default: z.string().min(1),
        selectors: z.array(z.object({ variable: z.string().min(1), provider: z.string().min(1) }).strict()),
        unknownIfSet: Strings,
      }).strict(),
      z.object({ kind: z.literal('fixed'), id: z.string().min(1) }).strict(),
      z.object({ kind: z.literal('session-config'), default: z.string().min(1) }).strict(),
      z.object({ kind: z.literal('model-prefix') }).strict(),
      z.object({ kind: z.literal('unavailable') }).strict(),
    ]),
    tokenScope: z.enum(['attempt', 'unverified']),
    lastResponseVersions: Strings.optional(),
  }).strict(),
}).strict();

/**
 * What a worker needs to know to run this harness for the Deployment: where it ranks among the harnesses a worker
 * can run, the credential its runs read, and the models and efforts each reasoning tier asks of it. Generated into
 * myco-shared (`runner-harnesses.generated.ts`), which the Deployment and the worker both read.
 */
const RunnerManifestSchema = z.object({
  /** Where a worker ranks this harness among those it can run: lower first. */
  order: z.number().int().min(1),
  /** False for a harness that has a driver and that nothing offers: no runner detects it or takes work for it, and no page lists it. */
  offered: z.boolean().default(true),
  /**
   * How the harness comes to ask before a call, or what bounds a run on one that never asks (`Asking` in
   * myco-shared's `execution-profile.ts`): the Deployment offers only a harness whose runs can be bounded.
   */
  asking: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('native') }).strict(),
    z.object({ kind: z.literal('sandbox') }).strict(),
    z.object({ kind: z.literal('run-agent'), env: z.string().min(1), extensionsOff: z.record(z.string(), z.string()), sourceReads: z.record(z.string(), z.literal('ask')).optional() }).strict(),
    z.object({ kind: z.literal('unheld') }).strict(),
  ]),
  credential: z.object({
    /** The provider the harness authenticates against: a harness is not a provider. */
    provider: z.enum(['anthropic', 'openai', 'google', 'cursor', 'xai']),
    /**
     * The Deployment secret slot its runs read: a shared provider slot (`provider-slots.ts`), `own` for a slot of its
     * own named after the harness (labelled `ownSlotLabel`), or null where the Deployment holds none for it.
     */
    slot: z.enum([...PROVIDER_SLOT_NAMES, 'own']).nullable(),
    ownSlotLabel: z.string().min(1).optional(),
    /** When present, the stored key serves only model IDs under this provider prefix. */
    modelProvider: z.string().min(1).optional(),
    /** The variables the harness reads its credential from, in the order a value is matched to one. */
    variables: z.array(z.string().min(1)).min(1),
    /** Credential kinds it can use from its slot; absent means API keys only. */
    accepts: z.array(z.enum(['api-key', 'subscription'])).optional(),
    /** Whether a person can approve its own sign-in on another device, so a runner can hold one: its driver has a `signIn`. */
    runnerSignIn: z.literal(true).optional(),
  }).strict(),
  profile: z.object({
    /** The model each tier asks for; null holds runs at that tier until one is configured. */
    models: ReasoningTiersOf(z.string().min(1).nullable()),
    efforts: ReasoningTiersOf(z.string().min(1)),
    allowedEfforts: z.array(z.string().min(1)),
    /** What a configured model id must match, as a regular expression. */
    modelPattern: z.string().min(1),
    modelHint: z.string().min(1),
    /** Model aliases a run may resolve to a dated id of the family. */
    modelFamilies: z.array(z.string().min(1)).optional(),
    /** How a dated id of a family begins: the alias follows it (`claude-` + `sonnet` + `-…`). */
    modelFamilyPrefix: z.string().min(1).optional(),
    /**
     * What a model id its provider resolves to a model of its own choosing at each request matches, as a regular
     * expression: a run asking for one that reports another model, with no resolution listed, is unconfirmed rather
     * than mismatched.
     */
    providerAliasPattern: z.string().min(1).optional(),
    /**
     * A model for each tier, offered in Settings as one choice where a worker lists every one of them for the harness.
     * Each model is `<provider>/…`, under the provider whose login it needs. `description` says in plain words what the
     * preset sets.
     */
    presets: z.array(z.object({
      id: z.string().regex(/^[a-z0-9-]{1,64}$/),
      provider: z.string().min(1),
      label: z.string().min(1),
      description: z.string().min(1),
      models: ReasoningTiersOf(z.string().min(1)),
    }).strict()).optional(),
  }).strict(),
  /**
   * How a stop the harness explains in its own words is read as a coded reason (`run-text.ts` in myco-shared): each
   * pattern is a regular expression read without regard to case, and the first that matches the harness's error, its
   * in-band error code or what it wrote to stderr names the reason. The words are read on the worker and never stored.
   */
  diagnostics: z.array(z.object({
    code: z.enum(PATTERNED_DIAGNOSTIC_CODES),
    pattern: z.string().min(1).refine((pattern) => { try { new RegExp(pattern, 'i'); return true; } catch { return false; } }, 'pattern is not a regular expression'),
  }).strict()).min(1),
  worker: RunnerWorkerSchema,
}).strict().refine((r) => (r.credential.slot === 'own') === (r.credential.ownSlotLabel !== undefined), {
  message: 'credential.ownSlotLabel is required for, and only for, credential.slot: own',
  path: ['credential', 'ownSlotLabel'],
}).refine((r) => r.worker.models === undefined || r.worker.modelSetting !== 'none', {
  message: 'worker.models is listed only for a harness whose model a run can set',
  path: ['worker', 'models'],
}).refine((r) => (r.profile.presets ?? []).every((preset) => Object.values(preset.models).every((model) =>
  new RegExp(r.profile.modelPattern).test(model) && model.startsWith(`${preset.provider}/`))), {
  message: 'every preset model is a model id the harness accepts, under the preset\'s provider',
  path: ['profile', 'presets'],
});

export type RunnerManifest = z.infer<typeof RunnerManifestSchema>;

const HookFieldPathSchema = z.union([
  z.string().min(1),
  z.array(z.string().min(1)).min(1),
]);

/**
 * A manifest, with every key it may carry declared.
 *
 * Strict at the root: an undeclared key is refused by name rather than
 * dropped. A key in the wrong place reads exactly like a key that does not
 * exist — `hookResponse` written beside `registration` instead of inside it
 * parses clean and silently does nothing, and the only symptom is the
 * behaviour it was meant to configure never arriving. Refusing at codegen
 * turns that into a build failure that names the key.
 */
/**
 * How the agent's prompts are named (`@goondocks/myco-shared/prompt-identity`). `kind` is declared for an agent whose
 * transcript the Deployment parses; an agent whose hooks write its turn rows is `hook-owned`, derived from
 * `capabilities.turnRowSource` and never restated. `harness-key` names where the key sits on both sides, and
 * `granularity: turn` where that key names a turn rather than one submission, as its scheme does. `readBeforePin` names
 * the scheme that read the agent's transcripts before each transcript was pinned to one, where it is not `scheme`.
 * `evidence` names,
 * for a `transcript-only` agent that has a prompt hook, a hook-input fixture showing that hook carries no
 * per-submission key.
 */
const PromptIdentitySchema = z.object({
  kind: z.enum(['harness-key', 'stamped', 'transcript-only']).optional(),
  scheme: z.enum(DECLARABLE_SCHEMES),
  hookKey: z.string().min(1).optional(),
  transcriptKey: z.string().min(1).optional(),
  granularity: z.literal('turn').optional(),
  readBeforePin: z.enum(DECLARABLE_SCHEMES).optional(),
  evidence: z.string().min(1).optional(),
}).strict();
export type PromptIdentityManifest = z.infer<typeof PromptIdentitySchema>;

type TurnRowSource = 'hook' | 'transcript';

/** The declaration a manifest's block and turn-row source make together, or why the two disagree. */
export function resolvePromptIdentity(
  block: PromptIdentityManifest | undefined, turnRowSource: TurnRowSource,
): { ok: true; declaration: PromptIdentityDeclaration } | { ok: false; reason: string } {
  if (block === undefined) {
    return turnRowSource === 'hook'
      ? { ok: true, declaration: { kind: 'hook-owned', scheme: 'hook-mint-v1' } }
      : { ok: false, reason: 'an agent whose transcript writes its turn rows declares promptIdentity' };
  }
  const kind: PromptIdentityKind | undefined = block.kind ?? (turnRowSource === 'hook' ? 'hook-owned' : undefined);
  if (kind === undefined) return { ok: false, reason: 'an agent whose transcript writes its turn rows declares promptIdentity.kind' };
  if ((kind === 'harness-key' || kind === 'stamped') && turnRowSource !== 'transcript') {
    return { ok: false, reason: `promptIdentity.kind ${kind} requires capabilities.turnRowSource: transcript` };
  }
  if (!(PROMPT_ID_SCHEMES[block.scheme].kinds as readonly PromptIdentityKind[]).includes(kind)) {
    return { ok: false, reason: `scheme ${block.scheme} does not name ${kind} prompts` };
  }
  const keyed = block.hookKey !== undefined && block.transcriptKey !== undefined;
  if (kind === 'harness-key' ? !keyed : block.hookKey !== undefined || block.transcriptKey !== undefined) {
    return { ok: false, reason: 'promptIdentity.hookKey and transcriptKey are declared together, for a harness-key agent only' };
  }
  if (block.evidence !== undefined && kind !== 'transcript-only') return { ok: false, reason: 'promptIdentity.evidence is declared for a transcript-only agent only' };
  if (block.readBeforePin === block.scheme) return { ok: false, reason: 'promptIdentity.readBeforePin is declared only where it is not the current scheme' };
  if ((block.granularity === 'turn') !== turnGrained(block.scheme)) {
    return { ok: false, reason: `promptIdentity.granularity: turn is declared exactly where the scheme's key names a turn (scheme ${block.scheme})` };
  }
  return { ok: true, declaration: { kind, scheme: block.scheme, ...(keyed ? { hookKey: block.hookKey, transcriptKey: block.transcriptKey } : {}),
    ...(block.granularity === undefined ? {} : { granularity: block.granularity }),
    ...(block.readBeforePin === undefined ? {} : { readBeforePin: block.readBeforePin }) } };
}

const RecordIdentitySchema = z.custom<RecordIdentityDeclaration>((value) => {
  try { assertRecordIdentityDeclaration('', value); return true; } catch { return false; }
}, { message: 'recordIdentity must declare supported schemes, record kinds, source paths and evidence' });

const ToolResultSchema = z.custom<ToolResultDeclaration>((value) => {
  try { assertToolResultDeclaration('', value); return true; } catch { return false; }
}, { message: 'toolResult must declare a failure field or its absence, with evidence' });

const MarkerPathSchema = z.string().min(1).refine((marker) => !marker.startsWith('/') && !marker.split('/').includes('..'), 'A marker is a path inside the folder');

/**
 * The harness's own settings folder and how a person moves it. Every manifest path under `path` resolves inside a
 * moved folder, as do the home paths `carries` names; any other path stays where the manifest puts it.
 */
const SettingsFolderSchema = z.object({
  /** The folder the harness uses when nothing moves it. */
  path: z.string().regex(/^~\/[^/]/, 'A settings folder is a path under the home folder, written ~/...'),
  /** The environment variable the harness reads for a moved folder; a relative value is read against its working directory. */
  variable: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
  /** The variable replaces the default folder and disables sibling discovery. */
  exclusive: z.boolean().optional(),
  /**
   * What the harness writes in a folder on its first run there: files and directories that, all present as real entries
   * of that type with no link along them, mark a direct child of the home folder as a settings folder of this harness,
   * which Myco sets up like the default one.
   */
  markers: z.object({ files: z.array(MarkerPathSchema).default([]), directories: z.array(MarkerPathSchema).default([]) })
    .refine((markers) => markers.files.length + markers.directories.length > 0, 'A settings folder declares at least one marker').optional(),
  /** Home paths outside `path` that live inside a moved folder, by the relative path they take there. */
  carries: z.record(z.string().regex(/^~\//), z.string().min(1)).optional(),
}).refine(folder => folder.exclusive || folder.markers !== undefined, 'A non-exclusive settings folder declares discovery markers');

export type SettingsFolderDeclaration = z.infer<typeof SettingsFolderSchema>;

/** A harness that can run another harness's hook commands through compatibility settings. */
export const HookHostManifestSchema = z.strictObject({
  name: z.string().min(1),
  capture: z.boolean(),
  environment: z.record(z.string().min(1), z.string().min(1)).refine((markers) => Object.keys(markers).length > 0),
  sessionIdEnv: z.string().min(1),
});

export type HookHostManifest = z.infer<typeof HookHostManifestSchema>;

export const SymbiontManifestSchema = z.object({
  name: z.string(),
  displayName: z.string(),
  binary: z.string(),
  configDir: z.string(),
  /** Global detection directory. Omission also allows health install locations. Null disables detection. */
  detectionDir: z.string().nullable().optional(),
  /** The terminal client moved to this harness. Keep the editor registration where the desktop app is present. */
  terminalSuccessor: z.object({ name: z.string(), desktopLocations: z.array(z.string()) }).optional(),
  settingsFolder: SettingsFolderSchema.optional(),
  health: z.object({
    installLocations: z.array(z.string()),
    /** Per-session evidence; file paths may reference the canonical capture layouts with @transcripts. */
    activityLocations: z.array(z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('file'), path: z.string() }),
      z.object({
        kind: z.literal('sqlite'),
        path: z.string(),
        /** Environment variable overriding the data root, relative to which path is resolved. */
        dataHomeEnv: z.string().optional(),
        dataHomeDefault: z.string().optional(),
        /** One SELECT returning session ids and epoch-millisecond times, with ? bound to the retention cutoff. */
        query: z.string().regex(/^\s*SELECT\b/i).refine((query) => !query.includes(';'), 'One read-only SELECT is required'),
        sessionIdColumn: z.string(),
        timeColumn: z.string(),
      }).refine((source) => (source.dataHomeEnv === undefined) === (source.dataHomeDefault === undefined), 'A data-home override requires a default root'),
    ])),
  }).optional(),
  pluginRootEnvVar: z.string(),
  settingsPath: z.string().optional(),
  hookFields: z.object({
    sessionId: HookFieldPathSchema,
    transcriptPath: HookFieldPathSchema,
    /** Symbiont's hook payload key for the final assistant response text.
     * Defaults to `last_assistant_message`. Symbionts that deliver the response
     * only through the transcript file (e.g., Antigravity) can keep the default
     * — the payload won't carry that field and the normalized value stays
     * undefined. */
    lastResponse: HookFieldPathSchema.default('last_assistant_message'),
    prompt: HookFieldPathSchema.default('prompt'),
    toolName: HookFieldPathSchema.default('tool_name'),
    toolInput: HookFieldPathSchema.default('tool_input'),
    /** Symbiont's hook payload key for tool output. Defaults to `tool_output`,
     * then `tool_response` — the two keys runtimes deliver a tool's result under.
     * Same transcript-only caveat applies as `lastResponse`. */
    toolOutput: HookFieldPathSchema.default(['tool_output', 'tool_response']),
    /** Error carried by a completion hook that also reports successful calls. */
    toolError: HookFieldPathSchema.optional(),
    toolKey: HookFieldPathSchema.optional(),
    /** A delegation whose own hooks carry its id as the session, beneath the parent transcript. */
    delegationId: HookFieldPathSchema.optional(),
    delegationType: HookFieldPathSchema.optional(),
    shutdownReason: z.string().optional(),
    /** Env var fallback for session ID (e.g., GEMINI_SESSION_ID). */
    sessionIdEnv: z.string().optional(),
    /**
     * Where the session id sits in the transcript path, for a payload that carries none: each a regular expression
     * over the path with forward slashes, its first group the id, tried in order.
     */
    sessionIdFromTranscriptPath: z.array(z.string().min(1)).optional(),
  }),
  /** The environment variable the harness sets to its project directory for a hook: the launch preamble starts there. */
  projectDirEnvVar: z.string().optional(),
  /** What a hook reads from its standard input before anything else does. */
  hookInput: z.object({
    /** The field of the hook payload naming the workspace the hook runs for (its first entry, for a list). */
    workspaceFromStdin: z.string().min(1),
  }).strict().optional(),
  /** Resume command template with {sessionId} placeholder. Omit for IDE-based agents. */
  resumeCommand: z.string().optional(),
  capture: CaptureManifestSchema.optional(),
  registration: RegistrationSchema.optional(),
  capabilities: CapabilitiesSchema.optional(),
  /**
   * Per-agent-event lifecycle declarations. Keyed by the agent's hook
   * event name (e.g., `Stop`, `post_cascade_response`,
   * `post_cascade_response_with_transcript`). The daemon's stop
   * dispatcher reads `hooks[event_name].phases` to decide which
   * phase processors to invoke. See `HookEventDeclarationSchema`.
   *
   * Symbionts without a hooks block (or with an empty one) keep the
   * pre-refactor behavior: every stop event runs both phases in
   * sequence. That guarantees Cursor / Pi / Opencode / Antigravity
   * don't need migration when this block is added for the agents
   * that need phase-aware dispatch.
   */
  hooks: HooksManifestSchema.optional(),
  /** What a worker needs to run this harness for the Deployment; absent for a harness no worker runs. */
  runner: RunnerManifestSchema.optional(),
  promptIdentity: PromptIdentitySchema.optional(),
  recordIdentity: RecordIdentitySchema.optional(),
  toolResult: ToolResultSchema.optional(),
}).strict().superRefine((m, ctx) => {
  const resolved = resolvePromptIdentity(m.promptIdentity, m.capabilities?.turnRowSource ?? 'hook');
  if (!resolved.ok) ctx.addIssue({ code: 'custom', message: resolved.reason, path: ['promptIdentity'] });
}).refine(
  (m) => {
    const reads = m.capabilities?.canopyReadTools ?? [];
    const paths = m.capabilities?.pathBearingTools ?? [];
    // A canopy read is always path-bearing — if we declared canopy reads but
    // forgot to declare any path-bearing tools, that's a config error.
    return reads.length === 0 || paths.length > 0;
  },
  {
    message: 'capabilities.pathBearingTools must be non-empty when canopyReadTools is non-empty',
    path: ['capabilities', 'pathBearingTools'],
  },
).refine(
  (m) => {
    // TOML settings cannot share a JSON hooks file. Without an explicit
    // `globalSettingsTarget`, the installer's settings writer falls back
    // to `globalHooksTarget` — dropping a `[features]` TOML section into
    // a JSON hooks file produces a hybrid file the consuming agent
    // appends to (Codex), invalidating its trust-hash on every Myco
    // bootstrap pass. The schema-level check makes the bug class
    // structurally impossible for any new symbiont.
    const reg = m.registration;
    if (!reg) return true;
    if ((reg.settingsFormat ?? 'json') !== 'toml') return true;
    const hooksTarget = reg.globalHooksTarget;
    if (!hooksTarget) return true;
    if (!hooksTarget.endsWith('.json')) return true;
    const settingsTarget = reg.globalSettingsTarget;
    return (
      settingsTarget !== undefined &&
      settingsTarget !== null &&
      settingsTarget !== hooksTarget &&
      !settingsTarget.endsWith('.json')
    );
  },
  {
    message:
      'registration.globalSettingsTarget must be set to a non-JSON path when settingsFormat is "toml" and globalHooksTarget is a .json file',
    path: ['registration', 'globalSettingsTarget'],
  },
);

export type SymbiontManifest = z.infer<typeof SymbiontManifestSchema>;
export type SymbiontRegistration = z.infer<typeof RegistrationSchema>;
