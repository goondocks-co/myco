---
name: building-myco-discipline
description: Build Myco changes with one owner, one contract per operation and tests of observable behavior.
---

# Build Myco changes

Read `AGENTS.md` and `docs/architecture/myco-2.0.md` before choosing a runtime owner. Search Myco for the decision behind unfamiliar structure.

- Fix every affected caller before adding a guard. Delete gates made redundant by the fix. Prefer compiler checks, then rules a tool ships. Write no custom lint rules.
- Choose a file's role by what it does. Keep policy independent of operations, even where the import gate defers a pair. Fix misplaced dependencies before considering a per-file exception.
- Route shared changes through one owner. Run guards before mutations, hold leases across the operation and return fresh state even for empty inputs.
- When touching an operation, give it one shared contract. Validate once at each trust boundary. Pass typed values to one core implementation across HTTP, MCP and CLI.
- Define each closed vocabulary once. Key every meaning on it. Preserve unfamiliar values received from a separately versioned server.
- Return expected refusals as tagged values. Use a coded error class when the stack must unwind. Never decide from message text.
- Before removing validation or recovery, identify the input or state it defends and where that protection remains.
- Reduce tests as you go. Keep each behavior in one place where a caller sees it. Check refusal and admission. Report the test-to-product line ratio at merge.
- Smoke-test changed behavior in an isolated home. Compare both targets for shared server changes. Review the diff against the issue and contributor rules.

Follow [the search example](../../../docs/development/contributor-rules.md#adding-or-changing-an-operation) from the shared schema through registration, dashboard options and CLI decoding.

Use `myco-settings` for Deployment settings, `myco-outcome-tasks` for Myco agent tasks, `debug-capture` for member capture diagnosis, `myco-server-debugging` for Deployment refusals and schedules, `myco-server-provisioning` for Cloudflare Deployment lifecycle, and `dogfood-worktree` for isolated worktree builds and scratch-home smoke tests. Test service lifecycle through injected runners; isolate every harness home and stop only processes you started.
