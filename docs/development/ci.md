Every pull request runs everything, and the `check` job is the one required result. The aim is an answer within five
minutes, measured from the push to the finished `check`, waiting for machines included.

**Nothing is tested twice.** A passed run leaves an artifact named for the git tree it tested; for a pull request that
tree is the one its merge gives main. A push to main and a release tag look for that name first. When exactly these
files have passed, every job is skipped and `check` passes. When they have not, or GitHub does not answer, everything
runs. The nightly (`nightly.yml`) always runs: it catches what changes without a commit here, and it fills the caches on
main that pull requests read. A nightly failure opens or updates the one issue titled "Nightly full CI is failing" with
the failed jobs and commit. A release tag cannot publish unless exactly its files passed, before or in its own run.

**What runs:** lint and types; the native build; the tests; every parity scenario on both stores; every dashboard screen
in a browser; the Windows contracts; hook start-up on each platform; the self-hosted container. The Darwin
release-recipe jobs run when build or release inputs change.

`check` requires every job to succeed, including every part of a split job. Superseded pull request runs are cancelled;
pushes to main are not.

Time limits on hooks report as warnings on pull requests and main pushes, and fail only the nightly and a release.

## The test runner

`scripts/run-tests.ts` (`npm test`) gives each test file a Bun process, a home and a lock directory of its own, and runs
several at once: as many as the machine has cores in CI, at most four elsewhere. No file can reach another's
state, so files need no grouping, and a new file needs no entry anywhere.

```sh
npm test                                   # everything
npm test -- tests/member                   # one folder or file
npm test -- tests/member/helper.test.ts -t 'name of a test'
MYCO_TEST_SHARD=1/10 npm test              # one part, as a CI job runs it
MYCO_TEST_JOBS=1 npm test                  # one file at a time
MYCO_PARITY_ONLY='budget' npm run test:parity
```

A file passes when Bun ends with 0, says it ran a test, and reports no failure. A file still running after ten minutes is
stopped and named. A file that fails only with a Miniflare proxy or devalue internal assertion, `TypeError: Unable to
connect`, or D1 `Network connection lost` runs once more, and that second run is the result; the step summary names it.
What a test leaves running is ended with its file.
Any other failure is not retried. Failures are listed again at the end of the output, and each file's log and time are in
`target/test-reports/`.

`scripts/test-durations.json` holds roughly how long the slower files and the parity scenarios take. It decides which
files share a CI job and what starts first, never whether a test runs. When one part takes much longer than the others,
copy the times from the `times.json` in the run's `test-reports` artifacts.

## Bun runtime pin

`.bun-version` selects Bun for CI, release compilation and `make source-deploy`.
The server Dockerfile's `BUN_VERSION` default must agree with it. A compiled
binary embeds its compiler's Bun runtime.

Bun 1.4.3 corrects the failed `node:child_process.spawnSync()` result to match
Node: `pid: 0`, `status: null`, `output: null`. Bun 1.4.0 returned
`pid: undefined`, `status: undefined`, `output: [null, null, null]`.
The installer child-home tests require the safety refusal and no child PID;
they accept both failed-spawn sentinels. Their nine failures on 1.4.3 came from
requiring `undefined`, while the guard still refused each child before launch.

Minimal reproduction, run with each runtime from an empty scratch directory:

```js
import { spawnSync } from 'node:child_process';
const result = spawnSync('./does-not-exist');
console.log(result.pid, result.status, result.output, result.error?.code);
```

Bun 1.4.0 prints `undefined undefined [ null, null, null ] ENOENT`;
Bun 1.4.3 and Node print `0 null null ENOENT`. The change is documented under
[`node:child_process` in Bun 1.4.3's release notes](https://bun.sh/blog/bun-v1.4.3#node-child-process).
The [1.4.1](https://bun.sh/blog/bun-v1.4.1) and
[1.4.2](https://bun.sh/blog/bun-v1.4.2) notes do not describe this result change.

## Before pushing: `npm run check:pr`

`check:pr` runs what pull request CI most often fails on, locally. CI stays the
gate; this is the developer's early look.

- the dependency, migration, test-addition and server gates;
- the changed tests, every test that imports a changed file, `tests/meta`, and the tests of any consumer row below, as
  one run (`--jobs N` files at once, default half the CPUs up to 8; `--skip-importers` leaves the importing tests out and
  says so on the final line). A file that fails runs again by itself; it fails the check only if it fails again, and one
  that passes is named on the final line. Dashboard screens, the compiled-binary tests and the hook measurements follow
  the same rule;
- the build job's dashboard bundle and every generator `npm run build` runs, in a
  scratch copy, failing with the command whose output is not committed;
- the type checks and the consumer rows in
  `scripts/check-pr-plan.ts`: checks that read a change without importing it,
  each naming the CI job it stands in for. A row lists the tools its tests probe
  for (PowerShell, a C compiler, shellcheck, Python, Chromium); when one is
  missing, the row runs nothing and the final line names it as not run, with the
  tool. Rows for CI jobs that cannot run on this machine (the Linux and Windows
  hook-startup legs, the Windows ARM64 smoke, the Windows contracts, the installer
  under Windows PowerShell 5.1, the Cloudflare parity target, the
  image's build, boot and persistence, the Darwin release recipe) run nothing and
  appear on the final line as "CI only" exactly when a change reaches their inputs;
- every parity scenario on the self-hosted target, after the other checks, for changes under `tests/parity/`, database
  source or migrations, or anything the parity scenarios import. Other changes skip it.

Every command it starts gets a home and agent configuration directories of its
own under its temp root. It writes to `target/`, its temp root, and two paths
under `packages/`: worker-bundle preparation writes
`packages/myco/src/worker-bundle.generated.ts` (staging a transient
`packages/myco-server/wrangler.bundle-*.toml` while it builds), and DOM test
runs remove the dashboard's own React copies from
`packages/myco-server/ui/node_modules`, which `ensure-deps` accepts. The final
`check:pr:` line is always the last line it prints.

macOS distribution builds verify the staged executable against its release
checksum manifest. Tagged releases require this gate
before GitHub publication; see [macOS release signing](macos-release-signing.md).

Every main push and PRs changing build or release inputs also cross-compile
darwin-arm64 on Linux, then sign it on macos-15 through the release's shared
signing script and verify the staged raw binaries in execute mode.
The selector covers workflows, actions, scripts, package manifests and lockfiles,
and `.bun-version`; other PRs retain the native Darwin verification. The aggregate
allows the two release-recipe jobs to skip only when the selector says they are
not required. darwin-x64 remains signature-only in the release gate because the
runner's Rosetta cannot execute the Bun x64 build. Ad hoc signing with preserved
metadata is validated on an arm64 Mac against the Linux-built x64 release asset;
native x64 execution and the hosted workflow remain validation limits.
