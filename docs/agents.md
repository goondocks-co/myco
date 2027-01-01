# Agents

Check which agents can capture work, how they receive context and when to use [MCP tools](agent-tools.md) directly.

## Agents that capture

These are the integrations Myco can configure. The table describes the context each integration can deliver when enabled. Check the [live verification limits](#capture-limits) before relying on automatic delivery.

| Agent | Name to use | Starting context | During a turn |
|---|---|---|---|
| Claude Code | `claude-code` | Yes | Prompt recall |
| Codex | `codex` | Yes | Prompt recall |
| Cursor | `cursor` | At session start or after tool use | No prompt recall |
| Grok Build | `grok-build` | First tool result | No prompt recall |
| OpenCode | `opencode` | Yes | Recall through the plugin |
| Pi | `pi` | Yes | Recall through the extension |
| Cline | `cline` | Yes | Recall through the plugin |
| GitHub Copilot CLI | `copilot` | Hook runs, receipt unverified | Recall needs a tool call |
| Google Antigravity | `antigravity` | Once per conversation | No automatic prompt recall |
| Windsurf | `windsurf` | None | Use MCP on demand |

Other agents can use project knowledge through an access key; see [External agents](external-agents.md). Capture support and running Myco's own tasks are different: runners can use Claude Code, Codex or OpenCode.

## Connect an agent

`myco login <address>` sets up every capture agent it finds installed on the machine. An agent whose settings belong to another Myco installation is left alone and named. See [Join a Myco](quickstart.md) for sign-in and approval.

To connect an agent installed later, or repair its setup:

```bash
myco member provision claude-code
```

With no agent named, `myco member provision` sets up all detected agents. Running it again is safe. Start a new agent session afterward.

Provisioning writes each agent's **global user configuration**, shared across repositories. It preserves other settings. It does not require a project-local `.agents/` folder. `--root` selects the repository's membership; it does not change installation scope.

| Agent | Capture configuration | Myco tools configuration |
|---|---|---|
| Claude Code | `~/.claude/settings.json` | `~/.claude.json` |
| Codex | `~/.codex/hooks.json` | `~/.codex/config.toml` |
| Cursor | `~/.cursor/hooks.json` | `~/.cursor/mcp.json` |
| Grok Build | `~/.grok/hooks/myco.json` | `~/.grok/config.toml` |
| OpenCode | `~/.config/opencode/plugins/myco.ts` | `~/.config/opencode/opencode.json` |
| Pi | `~/.pi/agent/extensions/myco/index.ts` | The extension |
| Cline | `~/.cline/plugins/myco.ts` | Cline's global MCP settings |
| Copilot CLI | `~/.copilot/hooks/myco-hooks.json` | `~/.copilot/mcp-config.json` |
| Antigravity | `~/.gemini/config/hooks.json` (named `myco` block) | `~/.gemini/config/mcp_config.json` |
| Windsurf | `~/.codeium/windsurf/hooks.json` | `~/.codeium/windsurf/mcp_config.json` |

Shipped skills are linked to the agent's live skills location:

| Agent | Location |
|---|---|
| Claude Code | `~/.claude/skills` |
| Codex, Cursor, OpenCode, Pi, Copilot CLI and Windsurf | `~/.agents/skills` |
| Antigravity | `~/.gemini/config/skills` |
| Cline | `~/.cline/skills` |
| Grok Build | `~/.grok/skills` |

### Grok Build and Cursor

Set `GROK_HOME` before running Myco and Grok Build to move hooks, tools, skills and transcripts together. Run `myco member provision grok-build` to set up capture. Myco remembers the folder for updates, transcript discovery, removal and logout even when the variable is unset. In an interactive session, trust the project folder in Grok Build before its hooks can run.

Myco reads prompts and replies from the session transcript and gets tool results from Grok Build’s hooks. Project instructions arrive with the first tool result. A session with no tools receives no start context. Resuming continues the same session. Capture starts with new work and skips historical imports.

When the `grok` program is installed and has replaced your terminal client, updating Myco transfers capture to Grok Build. If you removed Grok Build capture, an update respects that choice. Myco keeps the Cursor hooks when it detects the desktop app. Existing Cursor sessions keep their name.

### Several accounts for one agent

Some agents let you keep a settings folder per account and choose one with a variable: Claude Code (`CLAUDE_CONFIG_DIR`), Codex (`CODEX_HOME`), Copilot CLI (`COPILOT_HOME`), Pi (`PI_CODING_AGENT_DIR`) and Cline (`CLINE_DIR`). Myco sets up each such folder the way it sets up the default one, and the paths in the tables above move into that folder. Claude Code's tools configuration moves too, to `.claude.json` inside the folder. Shared locations such as `~/.agents/skills` stay where they are.

Myco sets up a folder, and keeps it current with every refresh, when:

- the agent's variable names it in the shell you run Myco from (a relative value is read from that shell's working directory, as the agent reads it);
- it sits directly in your home folder and holds, as real files or folders and not links, what the agent writes there on its first run (for Claude Code, `.claude.json`);
- you name it: `myco member provision claude-code --settings-folder ~/accounts/claude-work`;
- Myco set it up before.

A folder that holds those files but fails a check (one is a link, or a file Myco would write leads outside the folder) is not written to. `myco doctor` lists every folder Myco set up and how it found it, names a folder it would not set up with the reason and the command that does, names a recorded folder that has gone, and names hooks that wait for your review in each folder.

To stop setting up one folder, remove Myco's entries from it and keep it from being set up again:

```bash
myco member provision claude-code --forget-settings-folder ~/.claude-old
```

Myco leaves a retired folder alone even while the agent's variable names it; naming the folder with `--settings-folder` sets it up again. Myco knows each folder by its real path, so an alias of a folder is the same folder.

Cursor keeps its hooks and tools in `~/.cursor` whatever account is signed in. Antigravity documents no way to move its settings. Myco does not cover moved folders for OpenCode or Windsurf yet.

To disconnect one agent:

```bash
myco member provision --remove claude-code
```

This removes that agent's Myco hooks, tools and skill links from every settings folder Myco set up for it. A shared skills folder keeps its links while another connected agent uses it. To sign the whole machine out, use `myco logout <address>`; see [Leaving a Myco](quickstart.md#leaving-a-myco).

## What is captured

Myco records your prompts, the agent's replies, its tool activity and plans as you work. Joining can also import earlier sessions, within the server's capture and retention settings.

Repositories under your capture folders, which the machine's first sign-in asks for, join automatically when an agent works in them. So does a clone of a repository that has a project you are in, wherever it is. For any other, use `myco member join` inside the Git repository. Change **Folders it captures** and **Extra plan folders** on your machine's page under **Settings › People and machines**.

When the server cannot be reached, capture waits on the machine. `myco member status` shows queued delivery and refusals; `myco member drain` delivers queued capture now.

### Secrets in captured text

Myco masks secrets it can recognise before captured text is written or sent from your machine, and the server masks them again before others can read them. It recognises:

- keys and tokens with a known prefix, such as those of GitHub, Slack, Stripe, AWS and the model providers;
- private keys, signed web tokens and sign-in headers;
- values on a setting line whose name says they are secret, such as `API_KEY=…` or `password: …`.

It does not recognise:

- a password typed as a plain word;
- a secret value with no known prefix, outside a setting line;
- anything inside an image.

Your coding agent's own transcript on your machine is not Myco's file, and Myco does not change it. Masking applies as text is captured: text Myco stored before it could recognise a secret is not masked afterwards. Your machine also keeps Myco's masked copies for a time. Cleanup can remove a session's state once it has been idle for 14 days with everything delivered, and the transcript a plugin writes for Myco once it has not changed for 30 days. Unsent records stay until they are delivered.

When something gets through, follow [If a secret got into Myco](secret-in-myco.md).

<a id="capture-limits"></a>

## Copilot CLI, Antigravity and Windsurf limits

These agents use the same login, provision and logout commands above. Copilot means the terminal CLI; provisioning it leaves VS Code's configuration alone. Antigravity is detected by the `agy` command on PATH. Windsurf’s English documentation now redirects to Devin Desktop, which uses a different hooks file; Myco follows the installed Windsurf IDE’s contract. Doctor shows connected hooks and their limits on one line. Connected configuration does not prove a session has reached Myco.

The matrix separates available contracts from live verification. The supported paths below have isolated configuration and payload tests. Copilot CLI also recognizes the installed MCP entry and lists the Myco skills; Antigravity CLI recognizes its MCP entry. Cells marked "live" were observed on one real session each on 2026-11-16 (Copilot CLI 1.0.106-6, Antigravity CLI 1.5.9, macOS). The Deployment parses both harnesses’ uploaded transcripts; the parser supplies prompts and replies, and Copilot tool results. Antigravity tools remain hook-captured because its transcript results have no call key. MCP calls and skill use still need a session that exercises them; no account sign-in or real Deployment was used for this verification.

| Capability | Copilot CLI | Antigravity | Windsurf |
|---|---|---|---|
| Session start context | unverified: the hook runs and the session start is recorded; whether the model sees the context is not observable from capture [C-hooks] | yes: the injected step is in the conversation (live, CLI 1.5.9) [A-hooks] | no: no session-start hook [W-hooks] |
| Prompt-time memory | unverified: hook docs say output is dropped; CLI 1.0.65 release notes say included [C-hooks], [C-releases] | not wired: PreInvocation carries lastUserInput and accepts injectSteps [A-hooks] | no: prompt hook has no model-context output [W-hooks] |
| Late memory at the first tool call | yes: delivered at the first tool call of the same prompt (live, CLI 1.0.106-6) [C-hooks], [recall] | no: tool-hook output carries no context [A-hooks] | no: tool hooks have no model-context output [W-hooks] |
| Prompt capture | yes: prompt hook (live) [C-hooks] | yes: transcript backfill (live) [backfill] | unverified: installed, signed-in app needed; prompt hook [W-hooks] |
| Tool-call capture | yes: input and result (live) [C-hooks] | yes: name and input, no result body (live) [A-hooks] | unverified: installed, signed-in app needed; read/write/command/MCP hooks [W-hooks] |
| Response capture | Deployment reads assistant messages from the transcript shipped at Stop [C-events], [transcripts] | Deployment reads planner replies from the transcript shipped at Stop [A-hooks], [transcripts] | unverified: installed, signed-in app needed; response hook [W-hooks] |
| Transcript import | Deployment parses uploaded event logs incrementally; earlier history still needs Project attribution [C-events], [import] | Deployment parses uploaded step logs incrementally; earlier history still needs Project attribution [A-hooks], [import] | unverified: transcript Project attribution needed [import] |
| Session end | yes: SessionEnd (live) [C-hooks] | no: no session-end hook; Stop ends an execution [A-hooks] | no: no session-end hook; response hooks end turns [W-hooks] |
| MCP tools | unverified: signed-in CLI and reachable Myco needed [C-mcp] | unverified: signed-in agent and reachable Myco needed [A-mcp] | unverified: installed, signed-in app and reachable Myco needed [W-mcp] |
| Skills | unverified: model invocation needs sign-in; CLI discovery passes [C-skills] | unverified: agent discovery needed [A-skills] | unverified: app discovery needed [W-skills] |

Copilot receives prompt recall at a completed tool hook: a signed-in machine's helper fetches it, and under an environment credential the prompt hook fetches it within its time bound and holds it for that tool hook. It counts as delivered only when the tool hook prints it. Prompt-hook injection remains unverified because the hook documentation and CLI release notes disagree. A turn with no tool call receives no prompt recall. Native prompt links look back at most 1 MiB through complete JSONL records, stopping once the source key is found; a missing, unreadable or ambiguous source leaves the delivered memory unscoped. Antigravity reads prompts from its transcript by source step identity; it injects the session block through SessionStart or PreInvocation once per conversation. Windsurf captures through its hooks and transcript while knowledge is available on demand through MCP and skills. Missing injection hooks do not block any session.

Transcripts are shipped at turn end. Earlier on-disk transcripts are discovered, but these three manifests declare no trustworthy Project attribution field, so automatic history import reports them as unattributable. It does not assign them to the current folder. Antigravity and Windsurf lack an explicit session-end hook; server idle closure remains available.

[C-events]: https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/streaming-events
[C-hooks]: https://docs.github.com/en/copilot/reference/hooks-reference
[C-releases]: https://github.com/github/copilot-cli/releases/tag/v1.0.65
[C-mcp]: https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers
[C-skills]: https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills
[A-hooks]: https://antigravity.google/docs/hooks
[A-mcp]: https://antigravity.google/docs/mcp
[A-skills]: https://antigravity.google/docs/skills
[W-hooks]: https://docs.windsurf.com/de/windsurf/cascade/hooks
[W-mcp]: https://docs.windsurf.com/de/windsurf/cascade/mcp
[W-skills]: https://docs.windsurf.com/de/windsurf/cascade/skills
[recall]: https://github.com/goondocks-co/myco/blob/main/packages/myco/src/member/prompt-context.ts
[backfill]: https://github.com/goondocks-co/myco/blob/main/packages/myco/src/member/transcript-prompts.ts
[transcripts]: https://github.com/goondocks-co/myco/blob/main/packages/myco/src/hooks/stop.ts
[import]: https://github.com/goondocks-co/myco/blob/main/packages/myco/src/member/import.ts

## Sessions that start other sessions

When one agent session starts another (an orchestrator launching a worker, or a script starting an agent), put the starting session's id in the new agent's `BAGGAGE` environment variable:

```sh
BAGGAGE="gen_ai.conversation.id=<your session id>" codex
```

Keep any other comma-separated baggage members. Replace an existing `gen_ai.conversation.id` member with your own id; percent-encode the id if it contains characters the [W3C Baggage format](https://www.w3.org/TR/baggage/) requires encoded.

Myco reads this member once, when the new session starts, and records the parent on that session. The session page's **Family** tab then shows both sessions in one family, with the parent above its children. Missing, malformed or conflicting baggage records no parent, and a resumed session keeps the parent it started with. The parent can be in another project: a reader who is in both sees its name and the project it is in. Otherwise it shows as "A session you can’t see", with no reason, whether it was never captured, was deleted or is in a project the reader is not in. Myco only reads baggage; the launcher sets it.

Of the other members, Myco reads only those of the [tools it comes with files for](tool-files.md): today `hypha.task`, the value of the Hypha task a session was started for. Everything else in `BAGGAGE` stays on the machine.

Your id is on the `Session::` line Myco adds at session start. A Claude Code session can also pass its own `CLAUDE_CODE_SESSION_ID`, which is its Myco session id. Sub-agents that run inside one session need nothing: they are already part of it.

<a id="telemetry-from-a-launcher-opentelemetry"></a>

### Telemetry from a launcher (OpenTelemetry)

A tool that launches agents, such as an orchestrator, can also report what it launched over [OpenTelemetry](https://opentelemetry.io/docs/specs/otlp/). Myco then lists each launch on the launched session's **Family** tab, under "Reports from launchers". Baggage, above, is what records a session's parent; a report is the launcher's own account of the launch and links nothing: it decides no parent, count or label. Telemetry never changes who spoke in a turn, and nothing is matched by time.

An administrator issues a key in the dashboard: **Settings › Connections › Add a connection › A launcher that reports activity**. The dialog shows the environment to set once: the endpoint base (this Myco's address) and the header, `Authorization: Bearer <key>`. Save the header then; the key is not shown again. A new key lasts 365 days unless you choose fewer. Connections shows the expiry date. Use **Rotate** before that date, then replace the header in the launcher. Rotation starts a new term of the same length and immediately stops the old key. After expiry, create a new key. Rotation and expiry leave existing reports available for 30 days from receipt. Connections lists the end date until the last of the key’s data ages out.

A telemetry key only accepts telemetry. It cannot read anything in Myco.

Give the sender both values. A sender that follows the OpenTelemetry environment variables takes:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://myco.example.com
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20<key>"
OTEL_EXPORTER_OTLP_PROTOCOL=http/json
OTEL_EXPORTER_OTLP_COMPRESSION=none
```

Myco accepts OTLP over HTTP as uncompressed JSON at `/v1/traces`, `/v1/logs` and `/v1/metrics` under that address, up to 1 MB a request. A span is tied to a session by its `gen_ai.conversation.id` attribute, which carries the session's id. A launcher's report lands only in an active Project that the key's creator is in, administrators included, and removing the person who made a key ends the key. Spans are kept for 30 days when they name a session. Logs and metrics are accepted and counted, not kept.

To check a sender, launch one agent with it and open that agent's session: its **Family** tab lists the report under "Reports from launchers". The key's row in Settings says when it was last used, and when its reports reach no session because the person who made it has no access. A `401` answer means the header is missing or invalid, or the key has rotated, expired or been removed. A `400` answer says what to change in the request.

To delete a key’s reports early, confirm **Remove** in Connections. Myco stops intake and hides those reports immediately, then deletes them and the key record in the background.

## What agents receive

See the [compatibility table](#agents-that-capture) for automatic delivery. A connected agent can also use [agent tools](agent-tools.md) on demand.

Where supported, Myco can supply project instructions at session start and relevant spores and plans during a turn. The project's **Context for sessions** switch is on by default.

Cursor, Grok Build and OpenCode use a small local connection to reach Myco's tools. They read and write the same project knowledge as the other agents.

On a machine signed in to two Mycos, an agent's tools reach the one its repository is connected to. Claude Code uses private project entries in its user configuration, keyed by the canonical repository root shared by subfolders and worktrees. Codex and Grok Build resolve tools from the session folder, and Cursor and OpenCode from the folders they have open. Cline doesn’t tell Myco its folder, so on such a machine its tools can’t choose. Claude Code accepts trust for the project or an ancestor folder; Myco leaves that trust decision to you. After a repository auto-joins, its waiting session receives a notice to reconnect Myco tools with `/mcp`. Doctor names each project's tools destination and any missing trust.

## Who sees what

[Check what you’ll share](access.md) before joining a project or connecting a bot.

You see the projects you are in: their sessions, spores, plans, code map and Myco's work there, in the dashboard and through your agents' tools. A project you are not in looks the same as one that does not exist. You are in a project when you create it or when an administrator adds you under **Project settings › People**. Administrators see every project. A sandbox or CI job sees the one project its code was made for. Raw capture is private to its uploader, whatever project it is in. Your machine's name appears beside your own work; other members see the member's name. Administrators can see machine names on **Settings › People and machines**.

Myco's own work requires a separately registered runner with a signed-in coding agent. Joining or provisioning a capture agent does not start a runner. See [Run your own Myco](self-hosting.md).
