# Contributor rules

`AGENTS.md` is canonical. This reference holds database and validation details for the changes named below.

## Source roles

The [server](../../packages/myco-server/roles.json), [dashboard](../../packages/myco-server/ui/roles.json),
[member](../../packages/myco/roles.json) and [shared](../../packages/myco-shared/roles.json) role files govern imports.
Match paths relative to `src/`. An exact file wins over the longest recursive `/**` prefix. Add a pattern only
when the new file needs one. Keep a single winner. List a core module as policy only if its runtime imports
stay within policy and shared code all the way down.

Each role can import itself, shared code and its `imports`. The `types` list permits erased imports only.
Pairs in `deferred` still need work. Fix violations at their source. For an unavoidable exception, copy the
file and rule from the diagnostic into [the exception list](../../scripts/role-exceptions.json) with a sentence
explaining the dependency. Remove it when the dependency goes. Run `npm test -- tests/meta/source-roles.test.ts`.

The member package reaches the server through the five entries in `packages/myco-server/src/operator/`, which the
server's `exports` map lists; any other path fails to resolve. Entries hold named re-exports only, and only names the
member package uses.

| Entry | Holds |
|---|---|
| `contract` | Light values and types the runner and command line share with a Deployment |
| `deployment` | Operations over either target's store: the first administrator and status reads |
| `hosted` | Statement text and answers for the hosted database |
| `native` | A Deployment in a local volume: create, migrate, serve and open it |
| `recovery` | Snapshots, holds, staging and credentials for recovery |

## Adding or changing an operation

1. Define request and answer schemas with `zod/mini` in the browser-safe shared package. Use `contract.ts`
   to infer types and retain unfamiliar values on receipt. Build strict sender objects at every depth and
   tolerant readers together, as in `myco-shared/src/search-contract.ts`. Keep vocabularies and limits in
   `search-types.ts` so clients can import them without the decoder.
2. Admit the request once and pass the typed value to the same core handler from each transport.
   Return fallbacks as data and expected refusals as tagged values. Give every refusal code a status
   in one complete table. The registration helpers translate refusals. Let unexpected errors propagate.
3. Bind the schemas and status table in the operation module (see `myco-server/src/api/search.ts` and
   `mcp/tools/search.ts`). A route uses the registration helper in `myco-server/src/auth/operation-handler.ts`
   that fits its caller and scope; a tool uses `toolOperation`. Reference the bound export in
   `routes.ts` or `mcp/registry.ts`. Require published keys, enums and bounds in `mcp/definitions.ts`.
   Serve the original result. Server fixtures and parity clients use `tests/helpers/served-answer.ts`
   to check successful replies against the registered schema automatically.
4. Export dashboard query options with an explicit key family, path, answer type and freshness, as in
   `myco-server/ui/src/hooks/use-search.ts`. Import contract types only.
5. In a separately versioned client, pick the fields it displays from the received schema, as in
   `myco/src/cli/member-reads.ts`. Print unfamiliar labels verbatim. On failure, identify the server
   and first unreadable field and explain how to update either side.

## Database operations

The SQL and change-count boundary is enforced by `tests/meta/db-layer.test.ts`: use the kernel's
`read`/`write`/`assertion`/`commit`/`readSet` definitions inside `db/`, returning `Bound` from family code.
Keep existing boundary allowances shrinking; remove one only after its entire file is migrated.
The operator's files in `packages/myco/src/server` have none: a statement they need belongs to a family in `db/`, and
opening a database file belongs to the native adapters in `platform/bun/`.

- Decide outcomes from a returned row or a named assertion. Match structured errors rather than fragments of messages authored by Myco.
- Fence with an assertion when the whole batch must refuse, or a conditional write with `RETURNING` when a per-row no-op is correct. New code uses neither guard tables nor fence tables nor `WeakSet` brands.
- When clearing, sealing, retiring or releasing, condition every statement on the exact identity and expected state; put the state transition last. Refusal changes nothing.
- Bind an earlier read's generation, revision or object key and recheck it in the commit.
- Every exit after an upload or claim starts leaves an owner for the work.
- A work predicate and its step share a selection function. Missing derived rows during a build do not establish that work is absent.
- Use numbered `?N` slots with labelled tuples. Shared fragments take slot names, and predicate builders receive real values.
- Generators must have runtime consumers. Move importers with a function; leave no compatibility re-export or export used only by its own file.
- Name files for their contents. Split near 300 lines by operation group. Use an options object for more than five parameters or a boolean flag.

## Schema steps

Preserve everything the running release reads: Cloudflare applies schema steps before activating the new Worker.
A step may add, but must not drop or rename a table, column, index or trigger named by the previous release
(including `INDEXED BY`) unless that code tolerates its absence. Remove it only after a release stops reading it.
Steps must resume safely after interruption, never run a statement whose cost grows with `events`, and never
rewrite every session.

`npm run check:migrations` enforces immutable shipped migrations; use a new step. The declarations gate is
`tests/meta/schema-step-ownership.test.ts`: declare dropped objects in `retires`, existing tables touched in
`reaches` (`reaching(tables, reason)` for builds, `changing(tables, reason)` for alterations, writes and drops),
and Deployment indexes in `deploymentIndexes`. Parallel unnumbered steps use `NEXT` until integration assigns a number.

For schema changes, run the populated upgrade and budget scenarios (`schema upgrade: a Deployment populated`
and `budget: populated schema upgrade`) filtered on both parity targets. Seed a changed table through its route
in `tests/parity/upgrade-seed/` if the carry refuses an empty table. A step narrowing CHECK, NOT NULL or UNIQUE
over older writers' values, or moving data out before dropping a column, needs a test at the release's shape.

### Table declarations

Declare every new storage table in `packages/myco-server/src/db/<domain>/table-declarations.ts` beside its writer.
Give its primary key in schema order, nature, scope, export disposition and session deletion action. Review the
table's stated nature against its writer and retention behavior. The gates check consistency with the declared nature.
Append carried tables to `EXPORT_ORDER` unless a dependency requires another position. An in-flight additive restore
saves an index into that order.

Session deletion pages and verifies the tables in `SESSION_DELETION_ORDER`. Add a phase action and session scope to
the table's declaration, then place it in that order. The phase's before-write name selects an implementation in
`db/sessions/deletion-phases.ts`. Run retirement uses `RUN_RETIREMENT_ORDER` for its children. A trigger action lists
all source tables whose migrated triggers write the declared table.

Document restore conversion clears the tables marked `export.conversion: 'clear'` in `SESSION_DELETION_ORDER`.
Each table marked for conversion needs a deletion phase and its own `session_id` column. Keep `session_turn_entries` before
`session_turn_totals` because the entry deletion trigger writes the totals.

Declare Project blob columns under the owning table's `objects`. Row holders drive the shared release checks
and recovery validation. Capture projections take their columns and order from `ingest/kinds.ts`. Give other row
holders their recovery validation order. A proof-held column joins additive restore's required object closure
when it sets `importRequires`. Give non-holding lookups a reason.
The recovery catalogue in `core/recovery-objects.ts` combines the registered-blob definition with independent
object families and their dispositions. Use object-key column names such as `blob_key` and `object_key` so the
migrated-schema gate can identify them even before they appear in a declaration.

Name any recovery transform. A rebuild adds its case to
`tests/myco-server/round-trip/cases.ts` and its name to `RoundTripCaseName`. Approximate rebuilds and unresolved
deletion actions are reserved for their existing allowances. An omitted primary table names what the import
loses. A derived table with an omitted disposition needs an approved allowance. When a step drops a declared
table, include it in `RETIRED_TABLE_NAMES` with the step's version and artifact disposition. Export import reads
the lists derived in `db/table-declarations.ts`. A refused name is allowed in header counts alone, but a row
under that name refuses the export. A skipped name is accepted and its rows are ignored. To report lost
data, add its version, display name and any namespace aliases to the shared `RETIRED_BACKUP_TABLES`.
The historical content and search groups supply their own dropped names and FTS shadows.

Run `npm test -- tests/meta/table-declarations.test.ts` and `npm run typecheck:tests`.

## Tests and dashboard

`AGENTS.md` owns the test-behavior and budget rules; `npm run check:test-additions` enforces common violations.
A test that reads source text is an architecture gate and belongs in `tests/meta`, which `npm run check:pr` runs on every change.
Use the real schema through shared helpers, real-client headers and prerequisites, and shared constants when
testing a limit. Assert caller behavior rather than private helpers or mocked product modules. Replace obsolete
tests when replacing their contract; delete tests that merely restate implementation.

Cost tests compare the same request at two scales, on D1 without planner statistics: equal cost or a bounded
increase. Replace plan and ceiling assertions with coverage of the reads and writes they protected.

Parity scenarios belong in `tests/parity/scenarios/`, registered in `tests/parity/parity.test.ts`; standalone
parity test files are not the CI entry. Use `ageRows` from the parity harness to age rows past a TTL.
`npm run check:pr` runs all self-hosted parity shards when its selection reaches parity.
Run changed scenarios on Cloudflare as well when target behavior differs.

Dashboard screens (`tests/ui-screens/`) run in CI and assert visible text. When changing or removing visible text,
search both that directory and `tests/myco-server-ui/` for the old text and update every expectation in the same commit.
`packages/myco/src/server-ui-assets.generated.ts` is generated by the build and test runner; never create or commit it by hand.

After changing the hook path, run `tests/meta/boundaries/hook-entry-closure.test.ts`; never raise its bundled-size ceiling.
For `check:ui` errors reaching server files, inspect dashboard imports: placeholder files holding `NEXT_*`/`LAST_*`
numbers import only other placeholder numbers. Keep schema steps and their database imports in separate files.

## Shared files and completion

Keep credentials out of output and copies. Keep real session identifiers and absolute scratch paths out of committed files.

Keep edits within the assigned ownership scope. Coordinate shared operations before changing another area's
module; new SQL still belongs in a file named for its operation, not its implementation lane.
In `scripts/test-durations.json`, edit only weights belonging to your changes. Current weight and shard policy
is in [CI](ci.md); run `node scripts/check-test-shards.ts` after test catalogue changes.

Run `npm run check:pr` once on the final commit and paste its whole final line in the report. It includes importing
tests, generated consumers and the selected self-hosted parity shards. The Cloudflare parity target is CI-only
in this command. Do not run whole test directories on top. Name any shard failure that passed alone,
whether the change reaches it, checks not run and why, and CI-only coverage. The filesystem-fence-eintr and
test-temp-fence checks can fail from worktrees under `~/.local/share`; distinguish a confirmed location-dependent
failure from a change failure. Report the behavior asserted by each changed test and any unmet rule.

Hooks stay enabled for every commit, including temporary ones: neither `--no-verify` nor `core.hooksPath`
overrides nor another bypass is allowed. Verify Git author and committer identity before committing; use the
repository owner's public identity rather than a machine-local email, without changing shared Git configuration.
