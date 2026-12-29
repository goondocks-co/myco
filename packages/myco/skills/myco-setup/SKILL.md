---
name: myco-setup
description: >-
  Finish setting Myco up on this machine: install the binary, join a Deployment,
  connect repositories and verify capture. Also use for a 1.4 cutover, an optional
  runner, or leaving the wrong Deployment.
when_to_use: >-
  Use when no Myco context arrives at session start, sessions are not captured,
  tools lack a credential, or the user asks to install or connect Myco.
user-invocable: true
---

# Setting Myco up

After verifying the installed binary below, lead with `myco setup --join <address>` when joining an existing Myco. It guides sign-in, project selection and global agent setup; `myco setup --status` reports observed progress without changing it. Bare `myco setup` continues from observed Deployment, membership and runner state. It uses the current repository's connection or the default Myco when possible, asks which observed Myco to continue with when needed, and offers starting, joining or running work when no journey is known. Use `--change` to ask for choices again or `--create`, `--join` or `--runner` to choose explicitly. Setup handles new owners, joining, running work and moving 1.4 history. Creation supports Cloudflare and loopback access on this machine.

The plugin supplies skills and remote tools. Installing the binary adds session and plan capture, import and optional runner commands. A working plugin alone does not mean capture is installed.

## 1. Verify or install the binary

Before invoking any Myco command, read the installation's `install.json` (normally `~/.myco/install.json`, or under `MYCO_HOME`). Require a `bin` matching the executable you intend to run. For a curl install, require a 2.x `version` and a `binary_sha256` matching that file. For an npm install whose marker lacks those fields, read the installed `@goondocks/myco` and platform package metadata without executing either binary: require matching 2.x versions and a hash match between the platform package's binary and the marker's `bin`. A source install uses `source: "checkout"`, a canonical `checkout` path, the full `commit` SHA, a development `version` (`0.0.0-dev+<describe>.b<id>`) and `binary_sha256`. Verify its hash and `bin`; this is a supported source build even though its version is below 2.x. The checkout need not still exist. This applies to commands on `PATH` and binaries outside it.

If the marker is missing, unreadable, names an older release, or does not match, inspect files without executing the binary. Use the installer's preview and obtain consent before replacing 1.4 with `--replace-1.4`.

Once verified, run `myco version`; use the verified absolute `bin` path if it is outside `PATH`.

For a source install on macOS/Linux, run `make source-install` from the checkout. It builds and checks Myco, then installs it where `myco update` would (`<home>/bin/myco`) and adds it to PATH. A worktree requires `ALLOW_WORKTREE_INSTALL=1 make source-install`. Personal source installs create no pins or wrapper. Plain `myco update` installs the selected channel release; run `make source-install` to return to source. On Windows, install an artifact cross-built on macOS/Linux using its own `update --source-checkout <build-machine-checkout> --source-commit <40-hex-commit>`; see the repository's `CONTRIBUTING.md` for the cross-build recipe.

Before installing, explain the binary destination and global agent configuration changes and obtain the user's consent. On macOS and Linux:

```bash
curl -fsSL https://myco.sh/install.sh | sh
```

On Windows x64, in PowerShell:

```powershell
irm https://myco.sh/install.ps1 | iex
```

The 2.0 Windows path is not yet verified. The installer picks the x64 or ARM64 build from the machine's own architecture; if it reports that it could not determine this machine's processor architecture, nothing was installed: run it from Windows PowerShell on Windows 10 1709 or later. Windows ARM64 joins Deployments and runs work but cannot host a Deployment on that machine; create one on Cloudflare, or host it on a macOS, Linux or Windows x64 machine. A binary destination containing whitespace is refused; choose a path with no spaces rather than retrying unchanged.

## 2. Join a Deployment

Obtain the Myco address or the administrator's one-time invitation command. An invite link is optional when you already sign in to the dashboard; a new teammate needs an administrator's invitation and GitHub account connection first. From the repository to connect:

```bash
myco setup --join <address>
```

Open the printed approval page in a browser signed in to that dashboard, check the code and machine, and approve. An administrator invites a new teammate through **Settings › People and machines** → **Invite a teammate** and connects their dashboard account with **Connect GitHub**. Invitations and join codes expire and work once; a refusal needs a fresh invitation.

An invite link for a new person shows what joining shares and asks. Without a terminal it joins nothing: it prints the text and a value for `--accept`. Show the user the whole text and let them decide; run the command again with `--accept <value>` only after they say yes. Never accept for them.

Setup resumes when rerun. `myco login <address>` is the manual sign-in and agent-setup path; login already provisions agents. Use `myco member provision --refresh` only when refreshing existing setup is needed. A bare host uses HTTPS; a loopback Deployment needs its full `http://127.0.0.1:8787` address.

For a new owner, run `myco setup --create cloudflare` or `myco setup --create local`. Setup chooses the address before GitHub registration, prints a private owner link, waits for linking and signs this machine in. Rerun after an interruption to resume from observed state. Local setup is loopback only; a foreground server runs in the user's separate terminal. See [Run your own Myco](https://myco.sh/self-hosting) for standalone server operations. Server commands select the sole existing Deployment, default to local on a fresh home and require an explicit `--target local` or `--target cloudflare` when both are held. A retained Compose installation also requires an explicit supported target.

## 3. Connect repositories

The first sign-in on a machine asks which folders hold the repositories it captures by itself; Enter means none. Without a terminal, or with `--yes`, it asks nothing and captures none by itself: ask the user which folders they want, then pass `--capture-folder <dir>` (repeat it) or `--no-capture-folders` to `myco setup` or `myco login`. Never choose folders for them.

Git repositories under those folders auto-join the default Deployment on the first agent hook. An existing project with that Git remote is reused, otherwise one is created. Change **Folders it captures** on the machine's page under **Settings › People and machines**. With no folder, each repository waits in **Needs you** until it is connected.

For a repository elsewhere, run inside it:

```bash
myco member join
```

Choose an existing project or create one. `myco member join --project <id-or-name>` and `myco member join --new [name]` make that choice explicit. `myco member status` shows connected repositories and pending or refused joins. Only Git repositories capture.

Start a new coding-agent session after setup. Confirm its session appears on **Today**; context alone does not prove the server recorded the session.

## 4. Move a 1.4 installation

Choose a Deployment and keep a backup of the old home before replacing its binary. Replacement stops old hooks capturing until sign-in and cutover finish.

```bash
curl -fsSL https://myco.sh/install.sh | sh -s -- --dry-run --replace-1.4
curl -fsSL https://myco.sh/install.sh | sh -s -- --replace-1.4
myco setup --cutover
```

Setup guides the move, previews changes and resumes after interruption. Use `--no-cutover` to leave the move pending. Repeat `--route <projectId>=<url>` to choose project destinations and `--skip <projectId>` to leave chosen history and spools in place.

For the manual path, sign in to the chosen Deployment and preview:

```bash
myco login <address>
myco cutover --dry-run
```

Review every destination and proposed agent and service change before `myco cutover`. For several Deployments, sign in to each first. A Deployment that does not hold a 1.4 project yet, such as a new one, gets it created by the move; only an administrator of that Deployment can run such a move. Use `--route <id>=<url>` for an explicit project destination, `--skip <id>` to leave history and spool in place, and, on the manual cutover command, `--map <old-dir>=<repo-root>` for transcripts from old directories. Preview with the same options you will apply. An unresolved or conflicting route needs a decision, not a guessed default.

Importing spores and their history from a Myco 1.4 vault requires an admin. An admin must first enable **Allow spore import** under **Settings → Advanced → New repositories and past sessions**; it is off by default, including after an update. Saving a single spore remains available to members. When the Deployment leaves 1.4 spores in the vault by this policy, cutover still completes once sessions and plans have moved, and agent setup proceeds. The vault stays untouched; an admin can enable the setting later and run `myco import --legacy <vault>` on the machine holding it.

Cutover preserves original vaults, verifies copies and records history and transcript progress separately in `~/.myco/member/cutover.json`. Changed agent settings and the 1.4 service are backed up under `~/.myco/backups/cutover-<stamp>/`; its `restore.md` describes how to undo those changes. Keep those backups. If earlier copies on other Deployments are reported, review them there before using `myco cutover --dismiss-earlier-copies` to acknowledge the reported copies locally. This contacts no Deployment and deletes no history; new or changed copies are reported again. Run it separately from the move or preview, with only `--legacy-home` if needed. A partial import remains unfinished; fix the named problem and rerun. It reports old extra plan folders; add wanted folders on the machine's page under **Settings › People and machines** → **Change folders** → **Extra plan folders**. Verify imported history and a new captured session before retiring old data. See [Moving from 1.4](https://myco.sh/upgrade#upgrading-from-myco-14) for fallback routing and additional homes.

## 5. Optional: enroll a runner

Capture, login and server startup do not enroll an executor. Continue only when the owner has chosen this machine to run this Deployment's agent work.

The following choice appears when the machine has no existing Myco setup.

On an always-on machine, run `myco setup` and choose **Run Myco's work**. On an already configured machine, use `--runner <address>` to choose runner enrollment explicitly. Sign in to a supported coding agent there under the service account. For a known Myco address:

```bash
myco setup --runner <address>
myco runner doctor --server <address>
```

An owner or administrator approves the printed device code. Check contact and agent sign-in on **Runners**. An administrator chooses the agents and the login each one uses under **Settings › Agents**: the sign-in already on the runner, or one given to Myco there. Each is tested on a runner before it is saved.

**Context for sessions**, **Code map** and **Learning** default on per project. Enable **Work without being asked** under **Settings › Agents** for automatic work. **Runs of one task at once** defaults to 2 across projects; a large initial history has a separate first-extraction ramp. See [Runners](https://myco.sh/runners).

To retire a runner, remove it from its machine page under **Settings › People and machines**. On the runner machine, check `myco runner status --server <address>`, then run `myco runner uninstall --server <address>`. Once the server confirms removal, uninstall clears the local registration and credential as well as the service. To enroll it again, run `myco runner register <address>` and get its new device code approved.

Workers that signed in with a member credential are retired. If `myco doctor` reports an installed legacy worker service, remove it with `myco worker uninstall --server <url>` before installing a runner.

## 6. Verify or leave

```bash
myco doctor
myco setup --status
myco member status
```

Read the results for credential, agent wiring, queued delivery, runner state and server reachability. Confirm a new session on Today and, when a runner is configured, a completed task under **Myco’s work**.

For the wrong Deployment, use `myco logout <address>`: it revokes this machine's member credential and removes local connections while preserving captured data and runner registrations. Logout reconciles each agent independently. If any agent configuration cannot be updated, it reports partial completion and the file problem; fix that problem and rerun the same logout command, including after the membership was removed. Do not treat a partial result as complete. If unreachable, `myco logout <address> --local-only` removes only local connections; an administrator must revoke the server credential.

Member machines update on demand with `myco update`. Installed runners update between runs; a combined member and runner home may need an interactive `myco update` or `myco member provision --refresh` after handoff to finish agent refresh.

## Plugin access keys

A plugin-only access key is project-bound and expires (after a year, unless whoever made it chose less). An administrator creates it in the dashboard; an expired key needs replacement. Installing the binary and signing in uses the user's own credential instead.
