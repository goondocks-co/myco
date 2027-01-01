# How to add an agent, a captured field or a clock job

Each list is in the order to work in. Where a step says what fails, leaving it out is caught for you. Where it says
**nothing fails**, check it yourself.

## An agent

An agent is a coding tool whose sessions Myco captures. Its manifest says almost everything; code holds only what
another agent does not already do.

1. **Manifest**: `packages/myco/src/symbionts/manifests/<agent>.yaml`. Start from the closest agent's. It names where
   the agent keeps its settings and transcripts, which fields its hooks send, and what its transcript can show. The
   schema in `symbionts/manifest-schema.ts` describes each field and refuses an unknown one.
2. **Templates**, in `symbionts/templates/<agent>/`: `hooks.json` for an agent that runs commands as hooks, or a
   plugin file for one that loads plugins (`hooksFormat: plugin-file`, and `hooksTemplateFile` unless it is called
   `plugin.ts`). Where the agent takes one, its MCP entry as well. Without the plugin file,
   capture is not installed.
3. **Generate**: `npm run codegen -w @goondocks/myco`. Everything named `*.generated.ts` comes from the manifests.
4. **Adapter**: only for an agent whose hook input or transcript location the manifest cannot express. Write it in
   `symbionts/<agent>.ts` and list it in `symbionts/registry.ts`.
5. **Parser**: only if the server is to read its transcript. Write it in `packages/myco-server/src/ingest/parsers/`, or
   reuse another agent's, and list it in `registry.ts` there. The manifest's `turnRowSource` and `transcriptFidelity`
   must agree with it, or `tests/meta/parser-manifest-parity.test.ts` fails. Without a parser, its hooks carry the
   whole session.
6. **Name**: `AGENTS` in `packages/myco-server/ui/src/lib/harness.ts`. The same test fails without it.
7. **Tests**: a real session with its text made up, in `tests/fixtures/`, read by `tests/myco-server/parsers.test.ts`,
   and one session through its hooks in `tests/member/hooks.test.ts`.
8. **Docs**: `docs/agents.md`. Nothing fails without it.

An agent that only captures stops here. One that also runs Myco's work has a `runner` block in its manifest and a
driver in `packages/myco/src/runner/drivers/`.

## A captured field

A captured field is one more fact on an event a machine sends, such as the session that started this one.

1. **The server takes it**: add it to its kind in `packages/myco-server/src/ingest/kinds.ts`, with a bound.
2. **Older servers are not sent it**: in `packages/myco-shared/src/member-protocol.ts` add a feature to
   `MEMBER_FEATURES` and the field to `FEATURE_FIELDS`. A server holds an event with a field it does not know, and the
   session's later events behind it. `tests/member/protocol-pins.test.ts` fails without this; pin the field there under
   `featureFields`, never under `optional`.
3. **The machine sends it**: give it to the kind's builder in `packages/myco/src/member/envelope.ts`, and set it in the
   hook that knows it. Pass words through `trunc`, which masks secrets and cuts to the bound. Words sent any other way
   are not masked, and nothing fails.
4. **The server keeps it**: a column in a [schema step](contributor-rules.md#schema-steps), read from the event in
   `ingest/projections.ts` and written in `db/capture/`.
5. **Deleting a session clears it**: if it holds a person's words or names another session, add the column to what
   `sessionDeletion` clears for `sessions`, in `db/capture/table-declarations.ts`; the deletion clears what is listed.
   A column that names a session also needs an entry in `sessionReferences` there, and the table check fails without
   one. For words, nothing fails. A field kept in another table follows that table's own `sessionDeletion`.
6. **People and agents read it**: through one [operation's contract](contributor-rules.md#adding-or-changing-an-operation),
   so the dashboard and the tools get it together.

## A clock job

A clock job is upkeep the server does by itself, such as closing runs nobody took.

1. **Declare it** in `JOBS`, in `packages/myco-server/src/core/jobs.ts`: how deep the server may be asleep while it
   still runs, what a person notices while it fails (`affects`), and the state it brings about (`converges`). The same
   wake can arrive twice, so a second run must change nothing.
2. **Implement it** in `JOB_IMPLEMENTATIONS`, in `core/jobs-run.ts`. The types refuse a declared job without one. Do one
   bounded page and answer `more: true` when some is left; the next wake comes sooner.
3. **Say when it may be left out**: `housekeeping` if nobody waits for it, `onWorkWake` if a request for work should run
   it at once.
4. **Test it** through a tick: one test that it does its work, and that a second tick changes nothing.

Its failures reach Health by themselves, under the area in `affects`. A new area needs words in
`ui/src/features/signals/words.ts`, which the types ask for.

Nothing else may start work on a timer: `tests/meta/boundaries/one-scheduler.test.ts` fails on one. Work an agent does,
with a model, is a task rather than a job: declare it in `core/task-catalogue.ts` and schedule it in `TASK_SCHEDULE`.
