# Contributing to Myco

Myco captures coding sessions and serves project knowledge back to agents. In 2.0, a server owns the data, member machines capture and read, and explicitly registered runners do Myco's agent work. Read [AGENTS.md](AGENTS.md) for repository rules and the [2.0 architecture](docs/architecture/myco-2.0.md) before changing runtime ownership. [Actors & boundaries](docs/architecture/actors-and-boundaries.md) defines who each surface serves.

For installing and using Myco, start at [Join a Myco](docs/quickstart.md). This page is for working on the repository.

## Publishable guides and assets

Edit public guides in `docs/`. Register a page in `docs/lib/nav.mjs` with its slug, title and short description. The sidebar, homepage directory, sitemap and `llms.txt` use this list. The homepage body is `docs/index.html` and the introduction for the machine index is `docs/llms.txt`. Edit those inputs and the templates in `docs/lib/`. The build recreates `docs/_site/`.

From `docs/`, run `npm ci`, `npm test` and `npm run build`. Serve the output with clean URLs (`/agents` serves `agents.html`) and byte ranges for the dashboard recording. Check the desktop and phone layouts. Preserve published slugs and heading links when moving material. Keep raw Markdown available at the matching `.md` URL.

Use a sample project with fictional data for dashboard media. The recording shows a keyword search, a decision and its source session. If the recording changes, update its poster, chapter stills and timings in `docs/site.js` together. The search ranking example in `docs/lib/demo.mjs` is illustrative.

## Set up a checkout

Install Node.js >=20 with npm, Bun (the version pinned in [.bun-version](.bun-version) is recommended), curl, unzip and a C compiler: `xcode-select --install` on macOS, or `apt install build-essential` on Debian/Ubuntu. Windows cross-builds also need MinGW (`brew install mingw-w64` or `apt install gcc-mingw-w64-x86-64`). Make checks these tools before building; a different Bun version prints a notice and continues. CI's setup is in [.github/actions/ci-setup/action.yml](.github/actions/ci-setup/action.yml).

```bash
git clone https://github.com/goondocks-co/myco.git
cd myco
make source-build
```

Make reinstalls the workspace or dashboard packages only when they no longer match the committed lockfile. This also recognizes installs made with plain `npm ci` or `npm install`. Use `make install` to prepare packages without building. Direct dashboard `build:ui` and `check:ui` scripts use the same check and require only Node and npm.

`npm run build:ui` builds the Deployment dashboard and embeds it in the ignored
`packages/myco/src/server-ui-assets.generated.ts` carrier. Codegen, lint, test
typechecking and source builds prepare it automatically. Each top-level `npm test`
invocation prepares generated modules with the invoking shell’s environment before
loading test isolation, including each CI shard. Descendant runners inherit completion
for that checkout and reuse its modules. Tests keep their isolated homes and PATH. The
local `.inputs.json` receipt beside the carrier caches hashes of the UI and shared
sources, build configuration, lockfiles and emitted assets. Source changes,
including deletions and changes with preserved timestamps, invalidate that cache.
Do not commit the carrier or regenerate it after rebasing. CI and release builds
generate it from the sources they ship; the embedded dashboard tests verify its
shell and assets are served. The generator still refuses unreachable stale chunks
and a missing dashboard shell.

The documentation site is built separately and is explicitly excluded from Make's preparation. Install its dependencies before running its scripts:

```bash
npm ci --prefix docs
```

Do not initialize a local vault to develop the 2.0 server. Keep test homes, credentials and databases separate from your real Myco installation. Tests that need a home should use disposable directories and the repository's isolation helpers; see [Test temporary directories](docs/development/test-temp-isolation.md).

## Repository layout

| Path | Owns |
|---|---|
| `packages/myco/` | Native member and runner CLI, capture hooks, agent integration, shipped skills and server operator commands. Retained 1.4 runtime code also lives here. |
| `packages/myco-server/src/` | The server: event processing, sessions, knowledge, settings, MCP and the task queue. |
| `packages/myco-server/ui/` | The user dashboard. |
| `packages/myco-shared/` | Contracts shared by the member, runner, server and dashboard. |
| `packages/myco-{darwin,linux,windows}-*/` | Platform binary distribution packages. |
| `plugins/myco/` | Generated plugin bundle; edit its sources under `packages/myco/skills/`. |
| `tests/` | Source tests, integration tests and architectural gates. |
| `docs/` | User site, architecture references and contributor material under `development/`. |

The server is authoritative for 2.0 session processing and knowledge. Hooks build events, append them to the member spool and deliver within their budget. They do not import the daemon or process sessions themselves. UI, CLI and MCP operations share underlying implementations; route shared-state writes through the capabilities in AGENTS.md.

## Check a change

Start with the smallest relevant tests:

```bash
npm test -- tests/member/
npm run lint
```

`npm test` is the canonical full test command. `make build` runs lint and the distributable build; `make check` runs lint and every test. Run the tests your change touches with `npm test -- <file or folder>`; the pull request runs all of them. `make build` also attempts a dogfood refresh in the main checkout. In a worktree that refresh is skipped. Use `make build-only` when you need artifacts without a dogfood refresh.

`npm run hooks:install` installs this repository's git hooks: a fixture check before each commit, and before each push the check of added tests that CI's build job runs, which takes a few seconds.

Before finishing a feature, run `make build` and smoke-test the changed behavior through the real command or runtime path. Use isolated homes for smoke tests. Do not install test services or connect test machines to real accounts.

For documentation changes:

```bash
npm run build --prefix docs
npm test --prefix docs
npm test -- tests/meta/
```

The docs CLI accuracy gate checks commands on published pages against the 2.0 CLI. Verify page labels and settings against the server dashboard's navigation and settings catalogue too. Every server command example must choose its target explicitly.

For shipped skill changes, regenerate the plugin bundle and both skill catalogues, then run their contracts:

```bash
npx tsx packages/myco/scripts/gen-plugin-bundle.ts
npm test -- tests/skills/
```

Generated files belong in the same commit as their sources. Skill trigger eval contracts check case structure and vocabulary; they do not prove a model will invoke a skill. See [Pull request checks](docs/development/ci.md) for the CI matrices and targeted shard commands.

## Dogfood deliberately

Development sessions are real project history. Preserve capture continuity and avoid destructive vault operations.

To install and deploy an exact source commit to your own Cloudflare Deployment, use [the guarded source-deploy command](docs/development/source-deploy.md).

Run `make source-install` from a checkout to build and check Myco, then install it where `myco update` would (`<home>/bin/myco`) and add it to PATH. It prepares SQLite, the dashboard and bundled files; it does not run tests. Open a new shell after installation to use `myco` on PATH. First installs print `myco setup`. Source builds keep their checkout and commit provenance; automatic updates leave them in place. Plain `myco update` installs the selected channel release, and `make source-install` switches back to source. No runtime pins or wrapper are created.

Using a different `MYCO_HOME` repoints the shell PATH block to that home and attempts to repoint Myco's shared `~/.local/bin/myco` link.

Installing from a Git worktree requires `ALLOW_WORKTREE_INSTALL=1 make source-install`. For isolated testing, use `make source-build` and the absolute artifact path with scratch homes and a scratch cwd, as described in the `dogfood-worktree` skill. Run `make build` and smoke-test changes before submitting them. A member has no capture daemon; restart only isolated processes you started.

### Source builds on Windows

Build the Windows artifact on macOS or Linux with `make source-build-windows` (x64), or `make source-build-windows-arm64` for an ARM64 machine (no MinGW needed; that build hosts no Deployment). Record `git rev-parse --show-toplevel` and `git rev-parse HEAD` on that build machine. Copy `packages/myco-windows-x64/bin/myco.exe` (or `packages/myco-windows-arm64/bin/myco.exe`) to Windows, then run it in PowerShell using the recorded checkout path and full commit:

```powershell
& 'C:\scratch\myco.exe' update --source-checkout '/absolute/path/on/build-machine/myco' --source-commit '<40-hex-commit>'
```

The cross-built executable installs through the native Windows held-executable handoff into `%LOCALAPPDATA%\Myco\bin`, with state in the selected Myco home. This is a cross-build workflow; building natively in PowerShell is outside its scope. For isolated Windows tests, set `HOME`, `USERPROFILE`, `MYCO_HOME` and `LOCALAPPDATA` to scratch directories before invoking the artifact.

## Pull requests and releases

Keep changes focused and explain the resulting behavior, the checks you ran and any validation limits. Add regression coverage when behavior changes. Keep comments about current behavior; put change history and decision rationale in the commit or PR description.

Release preparation and publication are separate. Prepare version and generated-plugin changes in a reviewed PR. The exact tagged commit must have green main CI and pass code-generation drift checks; verify the dry-run publication before publishing. Do not use a local successful build as evidence that a release is available. Members update on demand; runners update between runs.

Contributor references: [Release ordering](docs/development/release-ordering.md), [Plugin versions](docs/development/plugin-versioning-1709.md), [macOS signing](docs/development/macos-release-signing.md), [agent teams](docs/development/agent-teams.md), and the opt-in [worker smoke rig](docs/development/worker-smoke-rig.md).
