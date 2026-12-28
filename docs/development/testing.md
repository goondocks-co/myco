# What we test

A test earns its place when someone who uses Myco would notice what it catches: lost or leaked work, a wrong answer,
a command that fails, a page that lies, an update that breaks a machine. Everything else is a cost.

## The flows that must always work

| Flow | What must never happen | The walk through the real programs |
|---|---|---|
| **Capture** | A prompt, reply, tool call or plan is lost, doubled, or put on the wrong session or project; a hook slows or breaks the agent | `tests/cli/member-loopback-http.test.ts`, `tests/member/hooks.test.ts`; parity `session-*`, `raw-*`, `codex-recording`, `event-direct-body` |
| **Whose data** | Someone reads or writes what is not theirs; a secret is stored, shown or logged; a kept-out repository is captured | parity `session-authority`, `credential-revoke`, `grants`, `two-deployment-isolation`, `raw-privacy`, `repositories`; `tests/meta/authorization-boundary.test.ts` |
| **Joining and setup** | A person or machine cannot get in, gets in where it should not, or ends up connected to the wrong server | `tests/setup/journeys-*.test.ts`; parity `joining-walk-*`, `device-login`, `join-identity-claimed`, `github-link`; `tests/install` |
| **Finding knowledge** | Search or prompt context misses, misorders or invents what is stored | parity `search`, `search-paging`, `recall*`, `spores`, `plans*`, `cortex` |
| **Myco's own work** | Titles, cards, curation or maps stop, repeat, overspend or change the wrong thing | parity `learning-*`, `sessions-titling`, `spore-curation`, `canopy`, `budget-*`, `member-dispatch`, `scheduled-tasks`; `tests/cli/runner-compiled.test.ts` |
| **Updating** | A server or machine is left on a broken, older or half-installed release | `tests/cli/update-compiled.test.ts`, `tests/cli/runner-update-compiled.test.ts`, `tests/server/local-operator.test.ts`, `tests/server/cloudflare-operator.test.ts`; parity `server-updates`, `latest-schema-upgrade` |
| **Stored data** | An upgrade, backup, restore, clean-up or deletion loses data or leaves deleted data behind | `tests/server/*recovery*.test.ts`, `tests/server/*backup*.test.ts`; parity `object-lifecycle`, `storage*`, `plan-retirement` |
| **Dashboard** | A page fails, shows something untrue, or a button does not do what it says | `tests/ui-screens` |

Parity scenarios (`tests/parity/scenarios`) run against a real server, on the self-hosted and the Cloudflare side unless the
scenario names one of them (`only`).

## Writing, keeping and deleting

- Test at the outermost place where the behaviour shows: the command, the hook, the route, the page. Test a function by
  itself only when its answers are the behaviour (a parser, a budget sum, a version order), with a small table of cases.
- One test for a behaviour. If a walk already covers it, extend the walk. Do not add a second test one layer down.
- Test what must never happen before what usually happens: the refusal, the interruption, the wrong person.
- Give no test a time limit of its own: the default is 120 seconds. Name one only when the work needs longer.
- One representative case. No matrix of every boundary, size, mode or platform.
- A bug fix gets a test when the bug could hurt someone again and no existing test can be extended to catch it. A review
  finding gets the fix.
- Delete a test that reads source text, repeats wording, pins call order or wiring, checks a mock, or guards our own
  scripts. Delete it also when another test fails for the same break.
- A schema step never changes once it is released. Its own test goes when every server is past it.
- A change that removes tests says in its pull request what is no longer tested, breaks the protections nearby on
  purpose, and shows that a remaining test fails.

`tests/meta` holds the few rules about our own code that protect the flows above: permissions on every route, the one
database layer, secrets that are never read back, the hook path's size, the release recipe, and the fences that keep
tests away from real homes and services. Add one only for a boundary the owner decided.
