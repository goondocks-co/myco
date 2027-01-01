# The Myco tool surface

Eight tools. Every one takes `project` — a project id or the repository's git remote. Reads fall back to the credential's own project; writes without it are refused.

**Connected with an access key?** You have fewer: `myco_search`, `myco_cortex` with `instructions`, `list` and `get` of `myco_plans`, `myco_sessions`, `myco_skills` and `myco_spores`, and `myco_spores_write` to save and supersede. `project` is optional for you, sessions come as summaries, and the rest of this page is not offered.

## myco_search

One argument that matters: `query`. Returns ranked hits across spores, plans, sessions and conversation cards (one turn of a session), each with an id and a one-line preview.

Search one subject per search, as a plain question or a short phrase; several subjects are several searches.

The preview is for choosing. Fetch the hit in full with the tool that owns it.

## myco_cortex

| Operation | Answers |
|---|---|
| `instructions` (default) | this project's standing guidance, and its project id |
| `canopy_map` | the repository map |
| `projects_activity` | which projects are still active |
| `prompt_preview` | what memory one prompt would attach, and why |
| `retrieval_check` | whether search finds the answers it should: the project's kept questions, what search misses first, with the newest totals and those of a week before; `myco_spores` keeps and removes the questions and asks for a check |
| `storage` | administrators only: how full the server's database is, what holds the space, and when it would reach its limit |
| `decisions` | for an admin, the newest decisions Myco made with a decision model, and whether a person called each right or wrong |
| `decision_models` | for an admin, which decision model answers yes-or-no questions, why, and what text each one is sent |
| `server_update` | administrators only: the release this server runs, its channel, whether it updates itself, the newest release seen, when its machine last looked for one and what it found, whether a look is waiting, the last request and how many jobs are running |
| `agents` | administrators only: who does Myco's own work, in order, with each login by name and never its value, how each stands on each runner and why, what waits, and what moved to a later agent or stopped. The list is changed on the dashboard, under Settings → Agents |
| `plugins` | administrators only: the plugins that extend this server with other tools, each with its manifest. They are added, edited and removed on the dashboard, under Settings → Plugins |
| `signals` | what needs the person who asks and which step ends it (on the server for an administrator, on their own machines for anyone else), what Myco is repairing by itself, and what is only worth knowing; `unavailable` names the checks that could not be read |

`instructions` is the one to reach for. It is also how you learn the project id to pass as `project` on a write.

`prompt_preview` takes `prompt` (up to 16,384 characters) and runs the selection the prompt hook runs, with no session and nothing recorded as delivered. `chosen_by` says who chose. `decision_model`: a model judged the first ten notes and plans search finds, as it does in a session a person drives, and `judged` gives how likely each is to help; at most two are attached, often none. `distance`: each attached item carries the score it was chosen by, and `left_out` names the spores nearest the cut and the rule that stopped each. The answer also holds the block's text, and `skipped` naming why nothing was attached. `too_few_calibrated` means spores matched but the project has too few calibrated spores for any to attach yet; `too_few_calibrated` in the answer gives the count and the minimum. Use it to check why a prompt did or did not bring back a spore.

## myco_spores

| Operation | Does |
|---|---|
| `list` (default) | recent spores, each saying whether it holds a vector, whether it was saved or curated and from how many spores, and for a retired one what replaced it; `origin` (`curated` or `saved`) and `min_sources` list and count only those |
| `get` | one spore in full, by id |
| `save` | record a new observation |
| `supersede` | replace an existing spore, keeping the lineage |
| `consolidate` | merge related spores into a wisdom note |
| `obsolete` | retire contradicted knowledge or a feature dropped by decision |
| `erase` | administrators only, when a person asks because a spore holds a secret: clear its words for good and retire it if it is current; needs `id` and `expect_revision`, and answers where the text can still be |
| `retrieval_check_now` | asks for a check of the kept questions now, or joins the one under way; `myco_cortex` `retrieval_check` gives the result |
| `retrieval_question_add` | keeps a question with the spore or plan section that should answer it |
| `retrieval_question_remove` | removes a kept question, by `question_id` |

Writes need `project`. Pass the current `session_id` when there is one; member spore writes are accepted without it. Explicit PR/commit provenance is optional for members. `save` and `consolidate` also need an actionable `agent_line` of at most 158 characters: the situation in plain words, then the guidance. A line carrying a file path, flag or code symbol is refused; keep those in `content`. `type` names the kind of observation — `gotcha`, `decision` and the rest of the vocabulary the schema lists.

`retrieval_question_add` takes `question` (up to 512 characters, as a person would type it), `answer_type` (`spore` or `plan`), `answer_id`, and `answer_section` with the heading for a plan that has any. Use it when a search did not bring back a note you know answers the question. The question is asked with the next check, which runs daily; `myco_cortex` `retrieval_check` then gives its `standing`: `found` with its `place`, `missed`, `gone` when its answer was retired with nothing in its place, or `unchecked`. Adding a question again gives it the new answer. These three writes need `project`.

An external agent with a per-project access key reaches `list` and `get` here, and `save` and `supersede` through `myco_spores_write`, and nothing else. It supersedes only spores it saved itself; for any other the answer is `spore_id not found`. Its writes are attributed to the key rather than to a person.

## myco_plans

`list` (default), `get`, `save`, `receive`. Retain an unused plan as `abandoned`.

`receive` takes over a plan that carries a handoff: with `id`, `project` and the current `session_id`, it answers the plan as `get` does and keeps that this session was given the work, so both sessions show each other.

`save` requires `project` and the current `session_id`. Create with content and exactly one of `source_path` (file-backed) or `plan_key` (non-file-backed); update by `id` to preserve identity. Content is optional on update: omitting it makes the call a status-only transition. Status runs `active` (written, not started) → `in_progress` (being worked) → `completed` or `abandoned`.

## myco_sessions

`list` (default) and `get`. A session is the record of one agent conversation: what was asked, what was done, what came out of it. `get` by id is how you read what an earlier session actually did rather than guessing from the diff.

## myco_outcomes

`list` (default) and `report`. `report` records one pull request, issue, tag, release or deploy you created in this session. It takes `session_id` (your own, from the `Session::` line), `kind` (`pr`, `issue`, `tag`, `release` or `deploy`), `artifact_id` (its own id: a number, a tag name, a release or deploy id), `url` (https, with no user name or password) and `project`. The answer carries `created`: true the first time, false for the same report again. The same artifact under a different URL is refused. A session that is not yours, or that was deleted, gets `session_id not found`. `list` takes a `session_id` and pages with `cursor`. Through the CLI, name the credential source: the complete `myco tool call` example in the main skill on an enrolled machine, or `--credential env` with `MYCO_SERVER_URL`, `MYCO_MEMBER_TOKEN` and `MYCO_PROJECT` set.

## myco_skills

`list` (default) and `get`. Every shipped skill with the text a client lists it by, and for one skill, where its body sits on this machine.

A machine running the Myco binary holds every body under its Myco home, and `get` names that path. An access key has no copy on disk, so `get` returns the text of the `myco` skill to it, and the ids of its references, each read with another `get`; for the other skills it says that they are not sent. A client that supports the MCP skills extension finds the same skill there by itself. The answer does not vary by project, though the tool takes `project` like every other.

## myco_agent

Read-only over Myco's own runs — what it ran, what came out, and what evidence was verified. You will rarely need it.

## Refusal names

| Name | Means |
|---|---|
| a missing-project refusal on a write | pass `project` |
| `unknown_tool` | that operation is not on your credential's surface |
| not found | the project does not exist, or your credential cannot see it |
| `not_served` | the operation exists in the schema and this deployment does not answer it |

All are terminal. Change the call or stop; do not retry unchanged.
