# Agent tools

Myco gives your coding agents tools for reading project knowledge and recording what they learn. The tools are served by your Myco at `/mcp`; connected agents discover them automatically. Hosted reviewers use a project access key on the same endpoint; see [External agents](external-agents.md).

## Context without a tool call

On [supported agents](agents.md#what-agents-receive), Myco can provide project instructions at session start and relevant spores and plans during a turn. The project's **Context for sessions** switch is on by default. Tools let an agent search deeper, revisit a session or save a discovery during its work.

Try asking your agent, “Search Myco for payment retries. Open the source session and explain why we check the event ID.”

## The eight tools

| Tool | Operations | What it is for |
|---|---|---|
| `myco_search` | Search | Find sessions, spores, plans and conversation cards. Use `myco_skills` for skills. Results carry stable IDs and retrieval hints. |
| `myco_cortex` | `instructions`, `canopy_map`, `projects_activity`, `prompt_preview`, `retrieval_check`, `storage`, `server_update`, `decision_models`, `decisions`, `agents`, `plugins`, `signals` | Read standing guidance and the project ID, read the repository's code map, see project activity, preview what memory a prompt would attach and why, see which of the project's kept questions search answers, or, for an administrator, see how full the server's database is, which release it runs and whether a newer one was seen, which decision model answers and why, what Myco decided with one, which agents and logins do Myco's work and what stops each, and which plugins it has. `signals` answers every member what needs them, what Myco is repairing by itself and what is only worth knowing: of the whole server to an administrator, of their own machines to anyone else. |
| `myco_plans` | `list`, `get`, `save`, `receive` | Read and maintain plans, and take over a plan that another session handed on. |
| `myco_sessions` | `list`, `get` | Revisit captured sessions. |
| `myco_skills` | `list`, `get` | Find the skills shipped with Myco and where their bodies are installed. An access key can read the Myco skill itself. |
| `myco_spores` | `list`, `get`, `save`, `supersede`, `consolidate`, `obsolete`, `erase`, `retrieval_check_now`, `retrieval_question_add`, `retrieval_question_remove` | Record durable knowledge, retire or replace stale findings, keep or remove a question search should answer, ask for a check of those questions now, and, for an administrator, [erase a spore that holds a secret](secret-in-myco.md). |
| `myco_agent` | `runs`, `run` | Read Myco's task run history and details. |
| `myco_outcomes` | `list`, `report` | Record each pull request, issue, tag, release or deploy you created in this session, and read what a session recorded. |

These tools read and edit project intelligence. Administration belongs in the dashboard and CLI. See [Actors & boundaries](architecture/actors-and-boundaries.md).

### Word search

`myco_search` searches sessions, spores, plans and conversation cards. Use `mode: "fts"` to search
words. Search by meaning falls back to words when it cannot answer. On a first page by meaning with
`match: "all"`, records holding every searched word come first when a searched word found in at most 128
records of their kind reached them: those meaning also found in meaning order, then the others in word
order. Each is marked `placed_by: "words"` and carries its word score; the rest follow by meaning.
Searched words leave out common words and words past the 16-word cap. Plan body passages are not
consulted for placement: a plan is placed only when its own title and text hold every searched word. `match: "all"` requires every
searched word, including words held across a plan's title and stored body. `match: "any"` accepts
any searched word.

Word search returns its best matches first, with title or line matches counted twice as much as body
matches. It ranks the newest matches together with every match of the question's less common words,
however old. A word found in more than 128 records of one kind is too common to bring older records
in for that kind, but still counts when scoring; `candidateWords` lists those words by kind (`chunk`
means a stored plan body). `nextCursor` continues through the remaining matches, newest first. Ties
favor newer records.

`partial: true` means more history remains outside the current window. `coverage.horizon` gives
the window's time edge when newer history was selected, otherwise null. A partial answer can have
no hits when its filters exclude the current window; follow `nextCursor` to continue checking.
`coverage.state` and `pendingBlobs` report whether older records or stored plan bodies are still
being made searchable. Later pages remain available for 15 minutes after the second page; restart
without a cursor after `cursor_expired`, which also answers when the Projects a search covers changed
since its first page. `order: "time"` lists one type (spore, plan or card) oldest first.

Repeated words and case variants count once. Questions with more than 16 distinct meaningful words
use the rarer words; `wordTruncation` reports `actual`, `searched` and the selected `words`, including
fallback from search by meaning. A short or long `match: "all"` question holding a word absent from
the records returns no hits. Search by meaning still uses the whole original question.

Example: `{"query":"repair windows service absolute path","type":"spore","mode":"fts","match":"any"}`.

### Name the project

Every tool accepts `project`: the project ID or the repository's Git remote. Pass it on every call. A read without it may use the connection's default project; a write without it is refused. Use `myco_cortex` with `op: "instructions"` to learn the project ID.

Search first, then fetch the result in full using its retrieval hint. When recording a spore, pass the current `session_id` when known. To supersede one, supply both `old_spore_id` and the existing replacement's `new_spore_id`. Retire a finding with no replacement using `obsolete` and a reason.

```json
{
  "op": "save",
  "project": "<project-id>",
  "type": "discovery",
  "content": "What we learned, where it applies, and why it matters.",
  "agent_line": "When a retried upload stores rows twice, give each upload one id so the retry is ignored."
}
```

### Record what you created

When an agent creates a pull request, issue, tag, release or deploy, it records it with `myco_outcomes` op `report`: its `kind`, its own `artifact_id`, its https `url`, and the agent's own `session_id`. The session page's Outcomes tab lists it beside the commits the session started and ended on, and links it when it is on GitHub. Myco records only what is reported. It never infers an artifact from commits, branch names or tool output. Reporting the same artifact again changes nothing, and the same artifact under another URL is refused. A launcher or CI step without MCP makes the same call through the CLI. The CLI always needs its credential source named. On a machine enrolled as a member, use the member's own credential:

```sh
myco tool call myco_outcomes --credential registry --json --input '{"op":"report","project":"<project-id>","session_id":"<session-id>","kind":"release","artifact_id":"v2.0.0","url":"https://github.com/<owner>/<repo>/releases/tag/v2.0.0"}'
```

In CI, set `MYCO_SERVER_URL`, `MYCO_MEMBER_TOKEN` and `MYCO_PROJECT` (all three) and pass `--credential env` instead.
When upgrading to typed credentials, have the Deployment operator reissue the non-rotating member token
with `token:mint --non-rotating` and replace `MYCO_MEMBER_TOKEN` in the calling environment.
The ordinary machine update upgrades stored memberships only.

A 2.0 Deployment does not serve plan deletion or the `myco_cortex` operations `digest`, `canopy_entry`, `notifications` and `maintenance_summary`. The code map is one map per project.

## Shipped skills

The `myco` skill guides ongoing work: when to search, what to read and how to record durable findings. Agents activate it when relevant. Clients that support slash commands expose the other four shipped skills under these names.

| Command | Purpose |
|---|---|
| `/myco-setup` | Install the binary and connect this machine to Myco. |
| `/myco-handoff` | Carry a working intention into another session. |
| `/myco-okf` | Build and maintain a project wiki in the repository. |
| `/myco-rules` | Keep project rules small, durable and canonical. |

Myco 2.0 ships these skills; it does not generate project-specific skills. See [Agents](agents.md) for their installation locations.
