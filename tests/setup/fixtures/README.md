# Guided setup fixtures

These fixtures supply the state and boundaries for setup journey tests. They do
not implement setup or claim the later journeys pass.

- `github.ts` supplies the registration conversion and both OAuth identities.
  Inject its fetch into `registerGitHubApp` and `createBunHandler`; unexpected
  requests throw. The same outbound fetch works with the D1 server adapter.
- Native service operations use the existing `ServiceOptions.runner` seam and
  `recordingPlatform()` from `tests/helpers/fake-service-manager.ts`. Pass the
  resolved Myco home as `defaultSpec`'s fourth argument. Omission retains the
  production default specification. The containment gate is
  `tests/meta/service-exec-boundary.test.ts`.
- `interrupted-state.ts` stages a converted GitHub App's private
  `sign-in-pending.json` and a runner that is enrolled but has no service, each
  through its production writer.

## Legacy home specification

Allocate a root under the canonical test runner's temp root, then call
`legacyFixtureHome(root)`. It contains a v76 vault made from the existing frozen
SQL fixture, two project folders with sessions, prompts and spores, a legacy
configuration ownership claim, Claude hooks and MCP, Codex MCP, and launchd and
systemd unit **files**. Its `env` supplies every child home and temp variable.
Run child commands with this environment and `cwd: root`.

The managed binary path contains a non-executable presence marker. Tests must
never execute it or submit these units to a service manager. Preserve the vault,
unrelated configuration and skipped project's spool byte for byte across retry.
Use separate fake Deployment destinations for the two projects to exercise an
interruption between destinations. A membership without migration receipts must
leave the vault discoverable; neither membership nor a backups-only cutover
record proves migration is complete.

The manual acceptance baseline is different: a signed 1.4.8 installed and used
inside a disposable VM. Only that VM supplies evidence about a real 1.4 install;
this file-only host fixture supplies no such evidence.
