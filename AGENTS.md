# Myco — Collective Agent Intelligence

Myco captures project memory and serves it back through context injection, MCP tools, and skills. This file is intentionally small: keep durable rules here, and let Myco carry dynamic project intelligence.

## Use Myco First

- `AGENTS.md` is for stable project rules, not changing project history.
- Use Myco context, spores, sessions, and plans for recent work, prior decisions, and dynamic guidance.
- When a rule depends on current initiative state or recent architecture change, prefer Myco over adding more static prose here.
- Before interpreting runtime ownership, read the [canonical architecture and feature ledger](docs/architecture/myco-2.0.md). The Deployment owns storage, MCP, event processing and the dashboard; the member owns capture and delivery. Verify the active entry point and its routing before labeling a module as the implementation of a surface.

## Dogfooding

- We develop Myco using Myco. The member sends project capture to its Deployment.
- Development sessions are real Project history. Preserve capture spools and Deployment data.
- After changing hooks or member code, run `make build` and smoke-test the compiled binary with an isolated home. Use `make source-build` to prepare native assets, the Deployment UI, generated carriers and a verified host binary without installing it.
- A native Deployment or registered runner keeps its running executable until its own process is restarted. Restart only the isolated process under test; preserve shared capture continuity.
- Personal source installs use `make source-install`: build once, verify, then let the candidate's guarded updater install into the selected home's managed destination and establish PATH. Worktree installation requires `ALLOW_WORKTREE_INSTALL=1`. Source installs create no runtime pins or wrapper; plain `myco update` returns to the selected channel release.
- For worktree tests, follow the `dogfood-worktree` skill: use an absolute artifact path, scratch home variables (including `LOCALAPPDATA`) and a scratch cwd. Restart only isolated processes you started.
- `make worktree-sweep` retires worktrees and branches whose PR has merged. Run it whenever; it holds anything it cannot prove is finished. To preserve a worktree whose PR merged but whose build output is still evidence, put a `.worktree-keep` file in it.

## Core Invariants

- `AGENTS.md` is the canonical rules file. Agent-specific instruction files should stay thin and point back here.
- Hooks in `src/hooks/` must stay thin and delegate to the member seam (`src/member/`): build the envelope, append it to the spool, drain under the hook's own budget. Do not put business logic or long-running processing in hook entry points. The hooks+member import closure is gated (`tests/meta/boundaries/member-seam-boundary.test.ts`): no daemon, grove, vault, db, host, or installer code behind a hook.
- The Deployment is the authority for event processing, sessions, spores and agent work. Agent work runs only on registered runners.
- Recurring Deployment work goes through the server wake tick, and every job and scheduled task it runs is declared in one registry (`packages/myco-server/src/core/jobs.ts`); the member binary registers no timers. Do not add ad hoc polling timers on either side. A dispatch limit queues the run; a per-day ceiling refuses it and the next wake decides again.
- Session ID is the durable key. Do not tie persistent state to hook lifecycle events.
- Write paths must be additive and idempotent. Do not overwrite or delete accumulated vault history casually.
- Maintain one canonical source of truth per concern. Derived files, stubs, and mirrors should stay thin and point back to it.
- One identity per thing, minted once. Every record that refers to a captured thing (a session, prompt, tool call, plan) MUST store that thing's canonical id, assigned at one point. Two minters for one thing are a defect: MUST NOT link records after the fact by matching content hashes, timestamps, ordering or other heuristics. A reference that resolves to nothing is a bug, and the invariant needs a gate that fails when it does.
- License is **Apache 2.0** (relicensed from MIT on 2026-04-29), applied repo-wide via `LICENSE` + `NOTICE` (© Goondocks Consulting LLC). Per-file headers are optional and not enforced. Do not introduce GPL- or AGPL-licensed dependencies.

## Non-Negotiable Rules

- Think before coding. Surface assumptions and ambiguities instead of guessing.
- Verify before asserting state. Before claiming which project/grove/daemon/database something belongs to — or that two of them share state — run the command that proves it and report only what the output shows. A URL slug, an injected memory, or a helper run in isolation is a hypothesis, not proof; label it as such until checked.
- Never build a claim on an unverified claim. If a step was a guess, verify it before it becomes the premise for the next conclusion.
- Prefer extending existing patterns over one-off patches.
- No workarounds. Fix a defect where it originates, as a pattern the next case gets for free. MUST NOT compensate downstream for a broken invariant: a read-time join that rebuilds a link the writer never recorded, a fallback or retry that hides a wrong result, a special case for one caller. When the source fix is large, say so and plan it; do not ship the workaround in the meantime.
- Plans are guideposts, not scripts: reconcile a plan's code against the current code before writing, and when a step would duplicate an existing surface or fight an existing pattern, follow the plan's intent and the existing pattern — surface the deviation, do not transcribe literally into a violation. Reviewers MUST check pattern-fit and duplication, not just fidelity to the plan.
- Prefer established architectural patterns like Vertical Slice Architecture, CLEAN architecture, CQRS, Dependency Injection, etc. when they are appropriate.
- Keep code DRY. Extract helpers or shared patterns when they remove real duplication.
- Write idiomatic TypeScript. Reach for the language's own constructs — higher-order functions, generics, discriminated unions, type guards, `as const` — instead of hand-rolled imperative equivalents. A cross-cutting concern that recurs across call sites (a guard, gate, claim/ownership check, audit, retry) MUST be expressed ONCE as a reusable abstraction applied at the definition — a higher-order wrapper or a single chokepoint every caller funnels through — never as a check copied into each caller. A check duplicated across entry points is a bypass waiting to be added: the next entry point that forgets it silently defeats the rule.
- One implementation per operation across surfaces. UI, MCP/symbiont tools, and CLI MUST share the same underlying code path for the same operation; a user and a symbiont doing the same thing MUST get the same result. Divergent implementations for one operation are a bug.
- Run tools declare required shapes and limits in their own description and input schema from the enforced constants, with a valid example. Refusals name what was not saved, the actual value and limit or offending item and reason, and the exact next call; out-of-order calls name the prerequisite step.
- Never swallow errors. Do not turn a failure into an empty or default result (e.g. `return []` when a call fails); propagate or surface it. Silent failure hides real problems — cross-tenant rejections, auth failures, lost connectivity — behind "no data".
- Follow the package [source roles](docs/development/contributor-rules.md#source-roles). Place new files under one winning pattern. Fix forbidden imports or record a reason for the individual file and rule.
- Avoid magic literals for meaningful values. Use named constants or an existing shared pattern.
- Comments are behavioral labels, not narrative. A comment states what the code does now, or a constraint the code cannot show on its own (an external-system quirk, a non-obvious invariant, an ordering requirement). It MUST NOT carry history ("was X", "previously broke", "self-heals"), decision-rationale ("pattern, not a special case", "pulled out so it's testable"), counterfactuals ("without this, X breaks" — state the requirement instead: "X requires this"), or cross-references to PRs, plans, tasks, reviews, findings, spores, or dates. The *why* lives in the commit message. Test: a comment that only makes sense to someone who saw this change is a defect; a comment that reads correctly to someone who never saw it is a behavioral label. Reviewers MUST reject any comment that narrates history, decision, or process.
- Prefer explicit configuration and user choice over heuristic detection when both are viable.
- Prototype generated content before building its plumbing. For any feature whose deliverable is generated content (a wiki, docs, reports, summaries, prompts), milestone 1 MUST be a cheap disposable prototype of the content itself — real sample output judged by a human. No format library, harness task, UI, or plan work for the feature until the content passes that judgment.
- When in doubt, ask whether the rule belongs here or should live in Myco context instead.
- Tests are a cost; the product is the value. Test lines MUST NOT outgrow product lines, and a change MUST NOT slow the pull request gate:
  - One representative case per behavior. MUST NOT enumerate every boundary, call point, size, mode or variant (kill at every boundary, fail at every call, N sizes × M modes). Where a full matrix is justified, it runs only in the full run.
  - Heavy tests run in the full run (nightly and release), listed in `scripts/ci-scopes.ts`, not on every pull request. Heavy means: nested `bun test` or binary processes, whole setup journeys, SIGKILL and resume, recovery and restore, D1 scale and cost, and parity beyond the smoke.
  - `npm run check:test-budget` (in CI's build job) fails a change that raises the pull request plan's runner time above its budget, or that adds test lines and raises the repository's test-to-product line ratio while that ratio is above 1.0 (deleting product code alone never fails it). Make room by deleting or demoting tests, never by raising the budget.
  - Nothing about tests may fail a run whose tests all passed, except the shard and job budgets that keep a job inside its time limit. Near-misses are reported, not failed.
  - Answer a review finding with the fix. Add a test only for a critical-flow regression the fix could reintroduce, and delete any test whose behavior another test already covers.
- Test behavior, not code. Assert what a caller, user or stored record observes: the response, the refusal, the persisted state, the rendered output. Never assert source text, file contents, call order, SQL or plan shape, or internal wiring. A test that breaks when the code is refactored without changing behavior is a defect. The one exception is an architecture gate that enforces an owner-decided boundary (source roles and import direction, one SQL layer, one settings writer, the hook seam, and the owner's security boundaries: member-bearer composition, member and document reads, daemon and supervisor start, auto-join locks); there the boundary is the behavior. A test that reads source text is an architecture gate and belongs in `tests/meta`, which `npm run check:pr` runs on every change. `npm run check:test-additions` (also in CI's build job) catches the common forms of these in the statements a change adds under `tests/`: a product table's `CREATE TABLE` run on a store, SQL or plan text in an assertion, exact or mechanism-named cost counts, product file paths, mocks of product modules, and black-box suites that import the worker or write rows; each refusal names the line and what to write instead. It reads only each statement's own text, so coupling through an alias, a helper or a variable is still a review item.

## Quality Gates

- When changing database operations, schema steps, dashboard text, or shared validation inputs, read [development rules](docs/development/contributor-rules.md) before editing and reporting completion.

- Run `npm run check:pr` before pushing.
- For local test loops, target the smallest relevant scope first: `npm test -- <test-file-or-dir>` or `npm run test:debug -- <test-file-or-dir>`. Do not repeatedly pipe the full `npm test` suite through `grep` just to find one failure.
- Before finishing a feature, run `make build` (it runs the checks too — no need to run `make check` separately).
- Before finishing a feature, smoke-test the changed behavior.
- When changing an installed, generated, or user-facing surface, verify it through the real command or runtime path, not only through unit tests.
- Use `make build-only` when you need the distributable build or when dogfooding member or server changes.
- For code changes, add or update tests when behavior changes.

## Global Install Architecture

Myco installs once at the per-user/global level for every symbiont. The member installer leaves project-local configuration alone.

- All symbionts install at the agent's global config location (e.g. `~/.claude/settings.json`, `~/.codex/config.toml`). Per-project `.agents/` folders are no longer required.
- Hooks invoke the `myco` binary directly by absolute path, written by the installer; `launcher.cjs` and `myco-run.cjs` are gone. A harness the Deployment parses wires only the retained set — session start, turn end (`Stop`/`SessionEnd`), prompt submit for injection, subagent start — and writes no turn row; see `docs/architecture/myco-2.0.md` §3.4. MCP is remote HTTP served by the Deployment; there is no local launcher or bridge process.
- Settings-merge for shared agent config files is required: Myco's hook/MCP/skills entries are upserted; user-pre-existing keys (e.g. Codex `[features].hooks`) must be preserved across install/uninstall cycles. Use audit-tracked TOML writes for Codex; atomic writes for every other agent.
- Provisioning manages global agent configuration. Existing project overrides are reported read-only and remain the user's responsibility.
- Capture spools live under `<MYCO_HOME>/member/spool/d-<deployment-key>/<project-id>/` and belong to `MemberSpool`.

## Actors and Boundaries

Three actors interact with Myco. Mixing them is the source of architectural drift.

- **Myco agent** — Myco's own intelligence runs, driven on a registered runner: seven outcomes (`extract-curate`, `turn-cards`, `vault-seed`, `title-summary`, `canopy-map`, `curate-spores`, `curate-plans`), each one prompt the Deployment builds with declared close evidence (`packages/myco-server/src/core/task-catalogue.ts`, `packages/myco-server/src/core/run-postconditions.ts`). Does work users don't do. Its tools come from the run-scoped MCP surface: a run-scoped credential whose allowlist is the task's declared tools, enforced at the MCP chokepoint — **not** the member's tool set.
- **Symbiont** — coding agents like Claude Code, Cursor, opencode, Codex that integrate with Myco via hooks + Deployment MCP + installed skills. Symbionts **use Myco; they do not control it**.
- **User** — the human. Uses Myco, controls Myco, reviews Myco-agent-generated data, and administers the Myco agent.

The surface each actor touches is fixed:

| Surface | Whose | For |
|---|---|---|
| **MCP tools** (`packages/myco-server/src/mcp/` declares and serves) | Symbionts | Read project intelligence and record spores and plans. No administrative ops. |
| **Skills** (`packages/myco/skills/` packaged + `.agents/skills/` project) | Symbionts | Workflows; may instruct the symbiont to invoke the CLI. |
| **CLI** (`packages/myco/src/cli/`) | Users (primary) and Symbionts (via skills) | Bootstrap + admin. |
| **UI** (`packages/myco-server/ui/`) | Users | Primary interface for ongoing work. |
| **Run tools** (`packages/myco-server/src/mcp/run-surface.ts`) | Myco agent | A run's allowlist from `TASK_TOOLS` in the task catalogue; writes attributed to the run. Two sets: the catalogued tools where a run's work is a member's work, and run-only tools (`mcp/run-definitions.ts`) for the run's own bounded reads, state and cursor — never in `SERVED_TOOLS`, never on the member side. A run's prompt and its instructions file are the Deployment's (`core/task-inputs.ts`); the retired local executor is absent from the binary; `tests/meta/no-1-4-reach.test.ts` pins that boundary. |

**Non-rules** (these are violations to push back on):
- Symbionts do **not** drive admin ops (restart, update, restore, backup). Add no MCP tool that does.
- The Myco agent does **not** share a tool surface with Symbionts. If a run needs a capability, add it to the run-scoped MCP surface and to the task definition's allowlist, not to the member tool set.
- "Agent-native parity" is scoped to the agent's editorial work — not a license to mirror every UI button as an MCP tool.
- Seeding writes spores to Myco, never project rules to `AGENTS.md`. User-requested rule authoring and maintenance go through the `myco-rules` skill.

Full discussion: [`docs/architecture/actors-and-boundaries.md`](docs/architecture/actors-and-boundaries.md).

## Deployment and Member State

- The Deployment is multi-tenant. Bind every read and write to the authenticated Project scope; derive no persistent Project identity from cwd or a filesystem path.
- Native and Cloudflare front doors share the same server core. Native storage is SQLite and local blobs; Cloudflare storage is D1, R2 and Vectorize.
- The member home holds memberships, routing, capture spools and machine settings. The member binary opens no local vault and runs no daemon or recurring job.
- Deployment settings use the admitted settings writer in `packages/myco-server/src/core/settings.ts`; machine settings use `packages/myco/src/member/machine-settings.ts`. Use the `myco-settings` skill for settings work.
- Capture goes through the member seam into an immutable Project destination, then the Deployment processes it. Agent work is dispatched only to registered runners.
- Cutover and `import --legacy` retain read-only legacy vault readers and the frozen v76 schema fixture. They preserve source history and refuse ambiguous destinations.
- A 2.0 install manages what 2.0 owns and leaves unmanaged repository files and settings for their owner to review.

## Capabilities (single writers for shared state)

Every shared resource below has exactly one sanctioned writer. Adding a second entry point that bypasses the capability is Myco's dominant historical bug class — silent drift between writers produced repeated bugs in gitignore coverage, missing companion files, and schema bypass. When the resource you're writing appears here, route through its capability. MUST NOT call the lower-level primitives directly from new code.

| Resource | Capability |
|---|---|
| Hosted operator record and deployment staging | `withCloudflareOperation` (`packages/myco/src/server/cloudflare-operation.ts`) — holds one lease across provisioning, restore, deploy and nested record/staging writes. |
| Worker attempt estimates, execution profiles and settled costs | `packages/myco-server/src/core/attempt-accounting.ts` — owns claim evidence and lease-authorized settlement. |
| Spore curation discovery, assignments and decisions | `packages/myco-server/src/core/spore-curation.ts` — owns bounded vector discovery, revision-bound decisions and guarded lifecycle authority. |
| Deployment and Project settings | `packages/myco-server/src/core/settings.ts` — admits each leaf, authorizes, validates, persists with its actor and re-arms affected schedules. |
| Machine settings | `packages/myco/src/member/machine-settings.ts` — owns validated member settings persistence. |
| Symbiont agent config (`.claude/`, `.codex/`, etc.) | `SymbiontInstaller` (`packages/myco/src/symbionts/installer.ts`) — manages hooks, MCP entries and audited harness settings; `symbionts/member-skill-links.ts` owns global member skill links. |
| Member provision record and hook repair generation | `member/provision-record.ts` — serializes record changes and retains the issued generation across settlement and logout. |
| Per-Deployment harness report hashes, diagnostics and trust receipts | `cli/member-keep-current.ts` — admits capability evidence, serializes each destination's reports and retires trust holds only against accepted markers. |
| Worker attempt directories and harness process ownership | `runner/run-directory.ts` — allocates a private attempt manifest before credentials, records process launches, and disposes or recovers only directories with no live owner. |
| A runner's own agent sign-ins (`<MYCO_HOME>/runner/d-<deployment-key>/logins/<agent>/<login-id>/`) | `runner/runner-logins.ts` — makes each login's private folder, marks one its provider refused, and removes only folders the server names. |
| Machine-wide turns on one agent login file | `runner/sign-in-turns.ts` — holds a kernel lock for that file from before an agent starts until it is gone, and records each agent by number and birth so the next holder ends one a killed runner left; what it can't end or prove it logs and sets aside once no job could still be running. Jobs, tests, sign-ins, model listings and every runner service take the same turns. |
| Runner update journal, binary handoff and guardian service | `runner/update.ts` + `runner/update-helper.ts` — serialize checks and replacement, admit verified releases only between runs, and retain rollback ownership until authenticated health. |
| Native Deployment volume, configuration and credentials | `LocalVolume` (`packages/myco/src/server/local-volume.ts`) — holds an exclusive lease for lifecycle mutations and the entire serving lifetime; native recovery publishes only into a fresh directory. |
| Project runtime pin approval (private user state or home Git metadata) | `packages/myco/scripts/project-pin-trust.mjs` — owns value-bound approval, pin publication with rollback and per-installation purge; readers share its generated policy. |
| Member capture loss counts (`<MYCO_HOME>/member/spool/d-<deployment-key>/<project-id>/capture-losses.json`) | `CaptureLossLedger` (`packages/myco/src/member/capture-loss.ts`) — serializes bounded loss accounting; session receipts queue dispositions through `recordSessionLoss()`. |
| `<MYCO_HOME>/member/spool/d-<deployment-key>/<project-id>/` | `MemberSpool` (`packages/myco/src/member/spool.ts`) — validates the immutable destination before capture and delivery; legacy adoption goes through `member/spool-migration.ts`. |
| Servers a repository sent to before (`<MYCO_HOME>/member/left-behind.json`) | `packages/myco/src/member/left-behind.ts` — written under the registry lock by the binding's writer and removal; only a terminal is told (`cli/left-behind.ts`), never a hook, request, report or log. |
| Member plugin transcript destination and Project adoption metadata | `member/transcript-routing.ts` — `memberTranscriptRoutingKey()` names transcript and claim namespaces; `adoptPendingTranscript()` assigns pending bytes to one Project. |

**Meta-rule (single writers).** When new shared state emerges — a file written by more than one caller, an invariant maintained by convention across helpers, a multi-file coordination contract — add a capability that owns it BEFORE adding the second writer. Discipline-by-convention is a bug class, not an architecture. Every row in the table above started as duplication-by-discipline that produced regressions until the capability was added.

**Meta-rule (structural invariants).** A capability is not done when it compiles; it is done when there is no callable sequence that can violate its invariants. Invariants encoded as *procedure* (call A, then B, then C in this order) are fragile — an exception in B can skip C, an empty input can skip the loop, a future maintainer can reorder the body. Encode invariants *structurally*:
- Wrap per-state-class writes in a helper that runs the invariant guard FIRST (e.g. `_writePerMachineFile(fn)` calls `_ensureGitignore()` before invoking `fn`).
- Compute responses from a FRESH read of the resource, not by piggy-backing the response on the last write's return value (an empty batch must still return the live state).
- When refactoring a function that had defensive try/catch or validation, audit each removed line for the question *"what input or filesystem state was this defending against?"* — the answer is almost always load-bearing, not cleanup.
- Pin externally observable behavior with contract-diff regression tests: every (input → status, error code, response shape) tuple the old code honored must survive the refactor. Happy-path tests catch zero of these regressions

## Update Safety

- Migrations and updates should preserve user state when possible. Prefer additive or idempotent reconciliation over destructive rewrites.

## Project Conventions

- **External agents** (Copilot code review, other non-members holding an access key): read with `myco_search`, and record what you found with `myco_spores_write` `op: "save"`, where you are offered it, citing the pull request you reviewed as `provenance_kind: "pr"` — see [docs/external-agents.md](docs/external-agents.md).
- Use `@myco/*` path aliases for imports from `src/*`.
- Mirror source tests at `tests/<module>.test.ts`.

<!-- myco:managed:start -->
## Myco Managed Guidance

- Myco tools take a `project` argument; pass this repo's git remote (or the project id from session-start context) — writes without it are refused.
<!-- myco:managed:end -->
