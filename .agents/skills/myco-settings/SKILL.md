---
name: myco-settings
description: >-
  Change a Myco deployment's settings safely, and add a new setting correctly.
  Deployment settings are one tier with one writer: every change admits the
  leaf, authorizes the actor, checks the leaf's own rule, persists it with its
  actor, and re-arms whatever schedule it moved — in that order, in one module.
  Bypassing that path is how one of those five steps quietly goes missing.
---

# Deployment settings

Myco 1.4 resolved settings across four tiers. 2.0 keeps two: what stays on the machine, and what the deployment holds. This skill is about the second.

## One writer, five steps, one order

Every write goes through the settings module, and it does five things in a fixed order:

1. **Admit the leaf** — is this a deployment-tier setting at all?
2. **Authorize the actor.**
3. **Check the leaf's own rule.**
4. **Persist it**, recording who changed it and when, inside a commit that re-checks the revision the change was made against.
5. **Re-arm** any schedule the change moved.

Every write carries the revision its caller read (`packages/myco-server/src/api/settings.ts`, `packages/myco-server/src/core/settings.ts`): `If-Match` holds the leaf's `revision` from `GET /api/settings` (for `PUT /api/embedding`, a JSON object of the three embedding leaves' revisions), `capabilityRevisions` from `GET /api/projects/{projectId}/capabilities` for a capability switch, or `revisions` from that route for a Project setting leaf. Absent `If-Match` is refused with 428; malformed `If-Match` is refused with 400; stale is refused with 409 naming the leaf, the actual and expected revision and the call to make next.

The order is the point. Splitting these across call sites is how some of the five steps eventually go missing on one path and nobody notices. A gate holds every write to that one module, keyed on the tables themselves, so a second writer fails the build rather than drifting.

**Never write the settings table directly.** If you find yourself reaching for the database, you are adding the second writer the gate exists to prevent.

## A leaf carries its own rule, as data

A leaf's rule is declarative data shared by the settings page and writer. Read the specs and rule types in `packages/myco-server/src/core/settings.ts` before adding or changing a leaf. Check existing stored values before narrowing a rule.

## Adding a setting

1. **Decide the tier.** Does the value describe the deployment, or this machine? Capture, spool and machine preferences never become deployment state.
2. **Add the leaf to the specs record**, with its rule if it has one. The list of deployment leaves is *derived* from that record, so a leaf cannot be named in one place and missing from the other.
3. **A gate holds that list against the architecture ledger.** A leaf with no ledger row fails it. That is the gate catching a setting nobody classified, which is exactly its job.
4. **Give it a rule if a wrong value would be expensive.** A byte cap on text a person edits; a range on a number that drives a schedule.
5. **If the setting moves a schedule, make sure the re-arm covers it.** Step 5 exists so a changed interval takes effect without a restart.

## Reading a setting

Absent is not zero, and the read side does not default for you. A leaf never written is simply absent from the map, and each reader layers its own default over that. When you add a reader, decide what absence means and say so where the default lives.

One reader is worth knowing by name: `instructionsTemplate` (`packages/myco-server/src/core/settings.ts`) returns `DEFAULT_SESSION_INSTRUCTIONS` (`packages/myco-server/src/core/session-instructions.ts`) when `instructions.template` has no stored row, and returns the empty string `""` when a stored row is unparseable JSON, non-string or explicitly empty. Blank output and an unset template have different meanings, and neither throws so a malformed row never blocks session start.

## Refusals

These answer a fault in the caller's own request. A conflict is the one to re-read and repeat: the answer names the revision to send.

| Refusal | Means |
|---|---|
| `not_deployment_tier` (400) | the name is not a leaf this tier owns |
| `unauthorized` (403) | the actor may not make this change |
| `invalid_value` (400) | the leaf's own rule rejected it, with a detail naming why |
| `retired` (400) | the leaf is retired and no longer writable |
| `unknown_capability` (400) | the capability name is not one of the four in `PROJECT_CAPABILITIES` |
| `malformed` (400) | the request body or `If-Match` header does not match the route's required shape |
| `conflict` (409) | the leaf changed since the caller read it; nothing was saved, and the answer gives the leaf, its actual and expected revision and the next call |
| `revision_required` (428) | the write sent no `If-Match`; nothing was saved |

A changed idle close does not rewrite sessions in the settings write: the commit records a generation, the catch-up rewrites deadlines in pages and activates it, and Settings shows what is configured, what is pending and what is in effect until then.

## Project capabilities

The four project capabilities (`PROJECT_CAPABILITIES` in `packages/myco-server/src/core/settings.ts`) are **Context for sessions** (`cortex`), **Code map** (`canopy`), **Learning** (`vault_evolution`) and **Curate overlapping spores** (`spore_curation`). On a live Project, the first three are **on by default** when no `project_capabilities` row exists; **Curate overlapping spores** (`spore_curation`) is **off by default** (`DEFAULT_OFF_CAPABILITIES` in `packages/myco-server/src/db/settings/admission.ts`) and requires explicit opt-in. An explicit opt-out stays off, and archived projects are excluded from automatic work.

Enabling a capability does not register a runner or turn on scheduled work. Myco's agent work runs only on registered runners. **Work without being asked** starts off. Projects with **Code map** on keep their map current after new capture, including during active work, within the refresh period and task limits. Repository tasks need a connected repository.

**Runs of one task at once** defaults to 2 across projects. Additional runs queue. First extraction of a large history ramps at two automatic runs a day until that initial history drains or the active window expires; recent live sessions have reserved daily slots. Use the settings module's effective capability read rather than testing for a stored row.

## The one setting people ask about

The session-start instructions template is text a person writes, capped at four kilobytes, served to every agent at the start of every session. It is not generated and nothing rewrites it.

It is keyed on the leaf name alone, so **one template serves every project on the deployment**. If a deployment hosts several projects with different needs, that is a limitation to know about before promising per-project guidance.
