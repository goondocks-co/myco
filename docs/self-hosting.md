# Run your own Myco

A Deployment is one Myco server. It holds your projects' sessions, spores and plans, serves the dashboard and agent tools, and queues Myco's own work. A separately registered [runner](runners.md) does that work using a coding agent signed in on its machine.

Install the Myco binary using the [installation steps](quickstart.md#1.-install), then choose where the Deployment lives:

| Run it on | Choose this when | What you need |
|---|---|---|
| Cloudflare | Teammates, remote runners or cloud agents need to reach it | A Cloudflare account and supported Node.js on the machine you deploy from; setup offers a private Wrangler install |
| This machine | You want a personal Myco reached only from this machine | The Myco binary on macOS, Linux or Windows x64; no Node.js or container runtime. Windows ARM64 cannot host one |

**At beta, self-hosting on your own machine supports loopback access only.** Use Cloudflare for a shared address. VM hosting and exposing a local server are covered only in the [unsupported appendix](#unsupported-self-hosting).

Choose the address before setting up GitHub sign-in. The sign-in callback belongs to that address; changing it means configuring sign-in again and signing machines in again.

From a repository you want to connect, start with:

```bash
myco setup
```

On a fresh machine, choose **Start a new Myco**, then Cloudflare or this machine. Setup continues an existing setup from what it finds on this machine; it asks which Myco to use when it cannot choose. To explicitly create a Deployment, use:

```bash
myco setup --create cloudflare
myco setup --create local
```

Setup asks for the account and address before creating Cloudflare resources. For local hosting, it asks for a port and whether to start at login or wait for you to run `myco server run --target local` in another terminal.

Before registering the GitHub sign-in App, setup asks who should own it. Press Enter for your personal account or enter a GitHub organization name. The owner manages the App in GitHub and can transfer it later. The choice leaves the App’s read permissions the same. Use `--org <name>` to answer up front. On a fresh setup, `--yes` with no `--org` selects your personal account.

Setup guides GitHub registration, private owner linking and this machine's sign-in, then asks about a project and a runner. A runner is a separate choice; creating a server never starts agent work by itself.

Rerun `myco setup` after an interruption, including a partial Cloudflare create. Existing resources are reused. Changing the account, address or resource names asks for approval again. Setup prints the private owner link and its expiry so you can open it yourself if a browser does not open.

`myco setup --status` reports progress without changing it; add `--check-remote` to check server reachability and sign-in. Hosted owner linking is checked through your Cloudflare login during setup; status leaves that check pending.

## Finish in the dashboard

Open **Today** and follow **Get started** for the next action. The checklist reflects what Myco can verify, including a live captured session, a ready runner and recent work that produced results. Imported history alone does not complete live capture. See [The dashboard](dashboard.md#get-started).

Creating a server does not start a runner. Choose a machine for Myco's work only when you want it to run tasks; for a loopback Deployment it must be this machine. Follow [Runners](runners.md) for sign-in, capacity and updates, and [Join a Myco](quickstart.md) for capture checks. To invite teammates, use **Settings › People and machines** → **Invite a teammate**; **Connect GitHub** gives them dashboard sign-in.

For automatic work, enable **Work without being asked** in **Settings** → **Agents**. The project switches **Context for sessions**, **Code map** and **Learning** are on by default. Scheduling starts off.

## Manual server commands

Use these when you want to perform the owner steps individually. Choose the address before configuring GitHub sign-in, then create the server, configure sign-in and link its first owner.

Server commands select the sole Deployment held on this machine, or default to local when there is none. If this machine holds both local and Cloudflare Deployments, pass `--target local` or `--target cloudflare`. The examples name their target explicitly. A retained Compose installation requires an explicit supported target; Compose itself is retired.

### On this machine

Run these in order, while the server is stopped:

```bash
myco server create --target local
myco server github-app --target local --url http://127.0.0.1:8787
myco server setup-owner --target local
myco server install --target local
```

`create` prepares storage and generates keys. `github-app` opens GitHub to register one public App for dashboard sign-in and read-only repository access; confirm there and return to the terminal. It requests Contents, Pull requests and Metadata read permissions, with webhook delivery disabled. `setup-owner` prints a private account-link URL. `install` starts the server and runs it whenever you log in. Run `create` before `install`; a home without a created Deployment is refused with `create` as the next step.

If `github-app` cannot open a browser, it prints the registration link for you to open. The command serves that page on the machine it runs on: from another computer, forward the printed port first (`ssh -L <port>:127.0.0.1:<port> <that machine>`) and open the same link there. The registration page works once. Run the command again if you need a fresh page. If the local server is running, stop its service with `myco server uninstall --target local` or press Ctrl-C in the terminal that runs it, then rerun the App command.

After the server starts, open the private link, sign in with GitHub, check the account and choose **Connect this account**, then **Open Projects**. The link expires after 15 minutes. Keep it private: whoever uses it can become the administrator.

If the link expires, stop the foreground server with Ctrl-C, or stop its installed service with `myco server uninstall --target local`. Rerun `myco server setup-owner --target local`, then start it again. The replacement link invalidates the previous one. Once an account is connected, owner setup refuses; use the existing sign-in and invitation flow instead.

The address is `http://127.0.0.1:8787`. If that port is taken, pass `--port <number>` to `myco server create --target local` and use that port in the sign-in URL too. Data lives in `~/.myco/server/local/`; service output goes to `~/.myco/logs/server.log`.

### On Cloudflare

Workers Free can host a Deployment, but allows [10 ms of CPU per invocation (requests and scheduled ticks)](https://developers.cloudflare.com/workers/platform/limits/#cpu-time). Heavy work such as transcript import or large reads may be cut short. Workers Paid removes that 10 ms restriction and permits a configurable CPU limit.

Myco first tries the configured CPU limit. If Cloudflare refuses it with code 100328, Myco records that fact in `server/cloudflare/record.json` as `cpuLimitRefusedRelease`, omits the paid `[limits]` table and retries the deploy or version upload once. Later creates and updates with that binary release omit it immediately; rollback activates an existing version and preserves the fact. Hosted restore uses the same negotiation for publication and carries the fact from its recovery journal into the restored record. A different binary release tries the limit again. To try immediately after upgrading the account to Workers Paid, run `myco server update --target cloudflare --cpu-limit` (or `myco server create --target cloudflare --account-id <id> --cpu-limit`). This flag probes the configured limit once for that run; acceptance clears the recorded refusal, and another 100328 records it again and retries without the table. A previously recorded refusal gets a short repeat notice. Myco does not query billing or subscription APIs.

Install Node.js from [nodejs.org](https://nodejs.org/en/download) on the machine you deploy from, then run:

```bash
myco setup --create cloudflare
```

Setup checks Node against the engine requirement declared by the Wrangler used to build this binary. If Node is missing or too old, it names the version needed and asks you to install it before retrying. Setup offers, with consent, to install the binary’s pinned Wrangler under `<MYCO_HOME>/server/tools/` (normally `~/.myco/server/tools/`). This needs no root access or global npm prefix. It then offers Cloudflare sign-in and account selection.

An existing Wrangler found in local/global npm packages is preferred when its major matches the bundled Wrangler and it is 4.57.0 or newer, the first release whose sign-in Myco can read; otherwise Myco uses its private pinned copy. A failed operator check also falls back to that copy and reports why; if neither works, the refusal retains the first meaningful diagnostic.

Discovery reads npm configuration and installed package manifests through Node; it starts no npm CLI and contacts no registry. Version probes disable Node compile caches, npm updates/logs and Wrangler logs/metrics. Commands execute the selected JavaScript entry directly through Node, so command-time package fetching is unavailable. `myco doctor` and `myco setup --status` report the selected version and runnable command. Identity-check failures retain Wrangler's diagnostic; only signed-out results offer browser login.

Older or damaged private tools are replaced by the same consented setup step. Under the operator lock, setup stages and verifies the replacement while existing tools stay available, then swaps it into place and restores the old folders if publication fails. Cleanup of unused installation folders is best-effort and does not fail a successful installation. Cloudflare credentials are removed from the install environment; npm global mode and location are explicitly overridden. Other server verbs never install tools; a missing compatible tool directs you back to setup.

The manual commands below use the account id chosen during setup. Myco requires it explicitly for a new Deployment so resources go into the account you choose.

```bash
myco server create --target cloudflare --account-id <account-id>
myco server github-app --target cloudflare --url <address-printed-by-create>
myco server setup-owner --target cloudflare
```

`create` provisions storage and deploys the server carried by your binary. Add `--dry-run` to preview the resources it would create or keep. Repeating a create keeps existing resources and keys and resumes unfinished provisioning.

For a domain you own in the same Cloudflare account, add `--url https://myco.example.com` to the create command. Otherwise use the printed `workers.dev` address. Make this choice before `github-app`; let that command choose its host-derived app name because GitHub App names are global.

Complete GitHub registration, then open the private link from `setup-owner` and choose **Connect this account**. The link expires after 15 minutes; rerunning setup replaces it. Hosted owner setup works through your Cloudflare login while the server keeps serving. It requires configured GitHub sign-in and refuses once an account is connected.

### Sign this machine in

After linking the owner, run this from a repository you want to capture:

```bash
myco setup --join <address>
```

Approve the printed code in a browser signed in to the dashboard, then follow **Get started** on **Today**. Start a new coding-agent session after setup. Runner enrollment remains an explicit choice.

## Check and stop the server

```bash
myco server status --target local
myco server status --target cloudflare
```

Run the command for your target. Local status distinguishes an installed service from a server actually answering; a loaded service alone does not prove it is healthy. Hosted status reports the recorded account, address and deployed version, and names any failure to read live state.

To watch a local server in this terminal, use `myco server run --target local`. Stop it with Ctrl-C. `myco server uninstall --target local` stops the installed service and keeps data; it does not stop a separate foreground process.

`myco server destroy --target cloudflare --yes` removes the Worker while keeping storage and keys. A later create can bring it back. `myco server destroy --target local --data --yes` deletes the local Deployment's data.

`myco remove` unregisters this home's member integrations and worker/runner services while preserving data. `--purge` deletes only the named 2.0 entries: `member/`, `skills/`, `bin/`, `install.json`, `runtime.command`, `runtime.home`, `logs/`, `runner/`, `worker/`, `installer-audit/`, `setup.json` and `last-update-check.json`. It preserves 1.4 files, their cutover receipt, `backups/cutover-*` and unknown entries, prints what remains, and removes the home directory only when empty. The confirmation lists each deletion. Purging a custom home requires a valid `install.json`; the default `~/.myco` home is also admitted. A membership alone does not authorize deleting generic directories such as `bin/` or `logs/`. The home is checked again after confirmation and deletion uses its unchanged canonical path. Purge refuses the user home, its ancestors, filesystem roots, the current directory and symlinked homes.

A home holding `server/` or a Cloudflare operator record refuses purge unless you also pass `--allow-deployment-loss`. Back up the Deployment first; the override admits deletion of `server/`, including its data and operator records. An installed native Deployment service blocks purge even with the override: run `myco server uninstall --target local` first. After `myco cutover` reports the move complete, check retained 1.4 backups before deleting legacy files by hand. In every other migration state, run `myco cutover --dry-run` and keep those files.

## Set up repository access

Repository access is part of registering the App. `myco setup`, or `myco server github-app --target local|cloudflare --url <address>` on a server with no sign-in yet, registers the App for the account or organization you choose, with read-only repository Contents, Pull requests and Metadata, its private key, and this server's setup address (`<address>/auth/github-app/installed`). Before GitHub's create page, Myco's own page says what the App may read. After GitHub creates it, the browser page sends you back to the terminal: the install link is printed only once the server holds the App's key, so GitHub's return after the installation can be answered. A native server is usually stopped at that point; the terminal then says to start it (`myco server install --target local`) and then open the link.

1. **Install it.** The terminal prints GitHub's install page for the owner you chose. It asks which repositories Myco may read: all of the account's, or only the ones you select. Either works; Myco connects only the repositories your Projects were joined from. Press **Install**. Only an owner of an organization can install the App on it; if you are not one, send them the link.
2. **GitHub returns you to Myco.** The setup address states only what GitHub confirms now of that installation, read with the App's key: installed, installed but suspended, no such installation, or GitHub could not be asked. It names no account and says nothing of approval or of which repositories are readable, since anyone can open the address with any installation number. Opening it changes nothing. Its one link opens **Settings → Repositories**, which names the account and connects Projects (below); a signed-out administrator lands there after signing in.

Rerunning `myco setup`, or `myco server github-app` on a server whose sign-in already works, checks the App's key and its installation apart from sign-in: with no key yet it names the key import (or finishes one that was interrupted); with the key held and no installation on the App's owner it prints the owner's install link again. For a native server Myco asks GitHub directly with its key. A hosted server's key cannot be read back on the operator's machine, so the command names **Settings → Repositories**, which asks GitHub whether the App is installed and links its install page.

The account that owns the App needs no approval: the server compares GitHub's numeric ids for the App's owner and the installation's account, never names. Any other account that installs the public App is used only once an administrator presses **Approve** for it in **Settings → Repositories**.

**Settings → Repositories → GitHub** carries a live checklist: the App is registered and the server holds its key; it is installed on an account whose repositories are used; a Project reads its repository. Each step is read from GitHub when the page opens and when you press **Test**; nothing is marked done by hand. A step that cannot be done yet says what it waits for. The section says "Repository access is set up" only once GitHub lets the App read a connected Project's repository; it tries at most three connected Projects, most recently connected first. A rate limit on GitHub's side reads as "GitHub's rate limit was reached; try again after …", never as a rejected key.

### A Project connects to its repository by its remote

A Project records each git remote its machines joined from, and which member's machine bound it. A remote is a name anyone can type, and the App's installation is what Myco can read, so Myco connects the two with no one choosing only where that grants nothing new: the remote was bound by a member who is, at that moment, an administrator in good standing, who could connect it by hand. Such a Project is connected to the repository its remotes name, with its default branch, when a usable installation of the App (the owner's, or an approved account's) reads it:

- when a GitHub remote is first bound to the Project, by a join or by a session start;
- when an administrator approves an account;
- each time an administrator opens **Settings → Repositories**, including when GitHub returns there after an installation.

There is no scheduled job and no webhook. When GitHub cannot be asked, nothing is stored and the next visit to **Settings → Repositories** tries again. A visit works through the Projects in turns that each stay well under the platform's limit on outbound requests, and the page follows each turn to the next.

Myco asks GitHub which installation of this App reads each remote's exact repository name ([repository installation](https://docs.github.com/en/rest/apps/apps#get-a-repository-installation-for-the-authenticated-app)), then reads the repository through that installation for its id, current name and default branch. GitHub decides what a name means now: a renamed repository answers under its new name ([renaming](https://docs.github.com/en/repositories/creating-and-managing-repositories/renaming-a-repository)), and both names are shown. Every remote of a Project is checked before deciding; when they name two different readable repositories, nothing is connected and the Project says so. Each connection goes through the same writer as a hand-made one, which confirms it with GitHub, under the name GitHub answered, before it is saved. A Project a person disconnected is left as it is by every one of these events.

Myco connects no Project by a GitHub remote bound by a member who is not an administrator, or bound before Myco recorded who bound remotes. **Settings → Repositories** lists each such remote's Project for administrators under **Projects an administrator connects**: the Project, the repository its remote names, who joined it, and **Connect**. A member promoted to administrator causes connections from then on; one demoted no longer does. A Project whose remote names no readable repository is not connected: its **Settings → Repository** says why (no GitHub remote, no installation reads it, its remotes name more than one readable repository, or it has more GitHub remotes than are checked at once) and offers **Connect** when the one repository is readable.

A person can still connect or disconnect a Project by hand: open its **Settings → Repository** and press **Connect repository**. The dialog lists every installation of the App; an installation by an account this server has not approved has **Approve**. Choose an account, one of its installation's repositories and the branch, then **Save repository**. A Project disconnected by hand stays disconnected: its **Settings → Repository** says who disconnected it and that Myco will not reconnect it by itself, and only a person connecting it again ends that. Backups carry the disconnect and who bound each remote.

The GitHub App section lists the approved accounts; **Remove approval** stops new tokens for that account's installations. The owner's installations need no approval and cannot lose it. Release tracking reads the same connected repository; it has no repository or token of its own.

### The App's private key

Registration installs the key GitHub's registration answer carries. To install a new key, after a rotation or a restore, generate one in the App's settings on GitHub (today under Credentials → Key pairs) and import it:

```sh
myco server github-app --target cloudflare --url https://myco.example.com --private-key-file <downloaded.pem>
# A native server is stopped around the import:
myco server uninstall --target local
myco server github-app --target local --url http://127.0.0.1:8787 --private-key-file <downloaded.pem>
myco server install --target local
```

Piped PEM input uses `--private-key-stdin`; key bytes never belong in command arguments. The command signs an App JWT with the existing Client ID and checks `GET /app` for matching identity and all three reads before storing anything. A wrong key leaves sign-in untouched. An interrupted or unacknowledged write can be replayed by rerunning without a key input; an unfinished import remains in the private operator journal until completion or `--discard-pending`. Remove the downloaded PEM once the dashboard shows the key step done; the command leaves it on disk and names its path. After verifying a rotated key, delete the old key in GitHub. To install or rotate a sign-in pair, explicitly use `--existing --client-id <id> --client-secret-stdin`.

Cloudflare stores `GITHUB_APP_PRIVATE_KEY` as a Worker secret, installed through the existing secret-bulk stdin route. Native stores the same single-line base64 PKCS#8 value in owner-only `server/local/secrets.env`; its private `.bak` can retain the prior key after rotation. An interrupted command holds the key only in its protected pending journal (0600 inside the target’s 0700 directory). No key is stored in the database or sent to members or runners. A native runner sharing the server’s OS user can read that user’s secret files; use separate OS users when that boundary is needed.

The App key is replaceable, not recovery material: backups do not require it, and restore ignores it if present in `--secrets-from`. After restore, generate a new key in GitHub and run the import again. Sign-in, capture and everything that does not read a repository work without the key; code tasks and release checks wait, and the dashboard names the command that sets it up.

Updating to the release that brings this removes every per-Project token and connection and drops release tracking's own repository. Before updating, note each Project's repository and branch, and turn **Work without being asked** off. Between the schema change and the new server going live, the previous server answers repository and release settings, code-task starts, member capture delivery and runner claims with "unavailable, retry later" (members keep their capture and deliver it afterwards), its release checks and scheduled code work fail on each wake, and sign-in keeps working. Finish the update so the new server goes live, then connect each Project again. A key a previous server saved under a retired name during that window is removed by the new server's own housekeeping.

Revoking a token is attempted every time, and it is confirmed only when GitHub accepts it. A token can stay usable until it expires, at most the hour GitHub gives it, in these cases: a request deadline fires after GitHub issued the token and before its answer reached the server; the platform fails to send an answer the server handed over; a run is cancelled while its repository answer is arriving, and the answer does not finish or cannot be read within the runner's ten-second cleanup allowance; GitHub refuses or does not answer the revoke request, which is tried once and logged; or the server or runner process stops while it holds the token. A checkout or release token can read one repository. The token used to list an installation's repositories can read repository metadata only, for the repositories that installation was given.

Each code task's runner receives a one-hour token that can read only the connected repository's contents, and revokes it as soon as its checkout finishes. A release check mints its own token for contents and pull requests, and revokes it when the check ends. Tokens are never stored or shown. Whether a task can start is decided from what the server has stored (a connection and the App key); GitHub is asked only when source is prepared, when a release check runs, when an admin refreshes installations or opens **Settings → Repositories**, when an administrator joins a Project from a GitHub remote, and when the setup address is opened after an installation.

## Back up and restore

For a recent mistake or bad update on a hosted Deployment, Cloudflare Time Travel is the everyday database protection: it can put the database back to any minute within the last 30 days on Workers Paid, or 7 days on Free. Before an update changes an existing database's schema, Myco obtains and durably records a restore point; it refuses the schema change if that fails. Deleted stored objects are held for at least 30 days regardless of plan, preserving the bytes an older database names. Objects deleted before the hold was installed remain unavailable. [Cloudflare Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/), [plan limits](https://developers.cloudflare.com/d1/platform/limits/).

Time Travel restores the existing database in place. Myco does not yet coordinate it with writers, runners, Durable Objects or search; read [the database-only restore boundary](architecture/hosted-rewind.md) before using it. Its history belongs to the database and account: it is not a copy you hold elsewhere. Deleting a database loses its earlier Time Travel history, even if Cloudflare later undeletes the database within its separate seven-day window. [Cloudflare database undeletion](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/undelete/).

Use a complete copy you hold for losing the database or account, recovering beyond the available history, or moving to another Deployment. Keep it outside the source Deployment's account and keep its recovery credentials separately. Native Deployments have no Time Travel; their complete copies provide recovery.

Make a complete copy with the backup command for your target:

```bash
myco server backup --to <backup-directory>
myco server backup --target cloudflare --to <backup-directory>
```

The command snapshots the database, copies every stored object the snapshot names, and verifies the copy. It does not copy recovery credentials; keep the credentials it names separately. Repeat the same command to resume an interrupted backup. Until it completes, the source retains objects the snapshot needs, so storage can grow.


For manual hosted backups, a storage read key lets Myco copy objects directly from the Deployment’s bucket. Each Deployment needs its own key: in the Cloudflare account that holds this Deployment, open **R2 → Manage API tokens → Create Account API token**, choose **Object Read only**, and apply it only to this Deployment’s bucket. A key made in another account or for another bucket is refused. Run `myco server storage-key --target cloudflare` and enter the **Access Key ID** and **Secret Access Key** in the hidden prompts. You can also pipe the two values on separate lines in that order. Myco checks read access and keeps the key on this machine. An interactive backup offers to add one before the export. Without a key, the backup continues at about 200 stored objects a minute.

**Create export** under Settings › Advanced › Backups makes an export: a relational copy of the records for importing into a server, which adds the records it is missing. It is not a backup. It is made while the server holds up to 10,000 records and about 8 MiB of them; a larger one is refused and names the backup command above. It omits stored files, settings and secrets, and an import rebuilds each session's turns from its records, so it does not reproduce everything: the per-turn record of Myco's own tool calls is not carried, a tool call or sub-prompt that sat outside a turn may be placed in one, and a failed large write may stop counting as an edited file. The import's result lists, per session, what it rebuilt and what was not available. The backup of a Deployment is the complete copy described here.

Each hosted backup pauses database requests while it exports the database: the dashboard and tools cannot read or save data, capture waits on members’ machines for later delivery, and larger databases take longer. The pause ends when the database export ends; the later download, local snapshot reconstruction and object copy do not keep the database paused. A backup that stops during the object copy says so; repeating the command then copies only the objects still missing, exports nothing and pauses nothing. This is a whole-database export, not a paged export. Capture already written to a member's spool remains there through retryable failures and is delivered on a later hook or drain after the Deployment answers again. A native backup copies the database and stored objects while the Deployment keeps serving. [Cloudflare export limitation](https://developers.cloudflare.com/d1/best-practices/import-export-data/#known-limitations).

**Settings → Advanced → Backups → Back up every** controls scheduled backups. Each hosted backup pauses database requests while it exports the database: the dashboard and tools cannot read or save data, capture waits on members’ machines for later delivery, and larger databases take longer. A hosted scheduled copy remains in the source account until an operator downloads it and turns it into a verified recovery artifact; it is not an independent copy the operator already holds. The schedule is optional, not a prerequisite for Time Travel. Choose its interval only with the export pause in mind.

To retain stored provider keys on restore, keep the original wrapping key separately from the backup. Native Deployments hold it in `<MYCO_HOME>/server/local/secrets.env`; new hosted Deployments write it to `<MYCO_HOME>/server/cloudflare/secrets.env` with owner-only permissions before sending it to Secrets Store. Never publish this file. Hosted Deployments created before this change have no wrapping key the operator can hold and restore with `--new-credentials`. The backup data itself remains restorable without that key.

Restore into a fresh Myco home and fresh resources. To replace a retired source, set `MYCO_HOME` to a new directory, then run the appropriate command:

```bash
myco server restore --target local --from <backup-directory> --secrets-from <credentials-file> --source-retired --yes
myco server restore --target cloudflare --from <backup-directory> --secrets-from <credentials-file> --account-id <account-id> --source-retired --yes
```

`--source-retired` confirms that the original serving instance has been retired. Replacement retains its identity and memberships; two addresses do not make those copies separate Mycos. If the source will remain serving, use `--fork` instead: it creates a separate Myco, keeps history and revokes copied credentials, invitations and active runs. The owner signs in again and reconnects machines.

With `--new-credentials`, omit `SECRET_WRAP_KEY` from the credentials file: restore installs a fresh key and removes the sealed credentials from its private copy before serving. It lists each credential name and where to enter it again; history is preserved. Supplying both the flag and a wrapping key is refused. Without this flag, the original key must open every stored credential.

After the new bucket exists, an interactive hosted restore offers a storage key for direct uploads. In Cloudflare, open **R2 → Manage API tokens → Create Account API token**, choose **Object Read & Write**, and scope it to the new bucket named by Myco. Enter the Access Key ID and Secret Access Key in the hidden prompts. To run unattended, pass `--storage-key-from <file>` with the two values on separate lines in that order. Before copying, Myco states the object count, the byte total and an estimated copy time with and without a key. Without a key it stops before importing the database; pass `--slow-object-copy` to accept Cloudflare’s rate-limited route, about 60 stored objects a minute. `--yes` alone does not accept it.

If the restore fails or is cancelled, the key stays in `<MYCO_HOME>/server/cloudflare/recovery-storage-key/key.json`. Rerun without `--storage-key-from` to reuse the key without a prompt. To discard the staged key, delete that file. The next run asks again on a terminal; without a key it stops unless `--slow-object-copy` is passed. If Cloudflare refuses the key, pass `--storage-key-from <file>` with a working key or delete the staged file to be asked again.

When the restore succeeds, Myco removes its staged copy. Any file supplied with `--storage-key-from` stays in place with its write key. You can delete the token in Cloudflare and run `myco server storage-key --target cloudflare` to add a read-only key for manual backups.

With `--new-signin`, only the original wrapping key is required when keeping stored credentials; combine `--new-signin --new-credentials` to omit `--secrets-from` entirely. Both paths work with `--fork` as well as replacement. For example: `myco server restore --target cloudflare --from <backup-directory> --new-credentials --new-signin --account-id <account-id> --source-retired --yes`. Then configure GitHub sign-in afterward with `myco server github-app --target local --url <address>` or `myco server github-app --target cloudflare --url <address>`. Hosted create re-runs preserve an existing Secrets Store key. Create and status report whether this machine holds the key file; they cannot verify it against Secrets Store. Keep that file for a restore that retains stored credentials. If it is absent and no independent copy exists, restore asks for stored credentials again with `--new-credentials`. Restore keeps its source and refuses an existing destination. For local recovery, start the restored server with `myco server install --target local`. Verify dashboard sign-in, projects, history, search and new capture before relying on the replacement.

## Update and recover an update

Run `myco server update --target local` as the user who runs the local service. Setup installs a separate, versioned program for the service. The first hand-run update of an existing service puts that copy in place. The command selects the newest eligible release on the server’s channel even when the service is down. Updating the machine with `myco update` leaves the service on its selected version.

If you run the server in a terminal without an installed service, stop it with Ctrl-C. Run `myco server update --target local` to migrate the volume with this machine’s program, then restart it with `myco server run --target local`.

For Cloudflare, run `myco server update --target cloudflare`. It installs the newest release on the server's channel, whichever version this machine runs. The first run binds this machine as the server's operator, so run it at a terminal; a script can run it once the machine is bound. Each run at a terminal also records where Node and Wrangler are, so updates that start by themselves use the same ones. If you move either, run the command once more. An update needs this machine's login to the server: if that has expired, the request is refused before anything changes. Run `myco login <address>`, then the update command; later releases are picked up by themselves again. Updating this machine alone does not update the Deployment. See [Updating Myco](upgrade.md) for member and runner updates.

**Before a local storage-format change, make and verify a full backup and keep its recovery credentials.** On a server that has never run `myco server update --target local`, make that backup before updating the machine with `myco update`: until the first run, a restart migrates the volume with the machine’s program. An older binary refuses newer storage. Local storage has no D1 Time Travel; recover into a fresh directory with a compatible backup or apply a forward fix.

A Cloudflare update that advances the schema uploads the candidate Worker, waits for live runner leases to finish, and holds writes while recording a D1 Time Travel bookmark, applying migrations, placing people in projects, and confirming the new Worker. The bookmark and update receipt are stored in `~/.myco/server/cloudflare/record.json`. Use the recovery command printed by the update or by `myco server status --target cloudflare` if it stops. For a Worker version that predates the fence declaration, the updating machine needs access to the hostname and a working GitHub sign-in redirect. Myco checks that sign-in before taking a claim and checks it twice under the claim. A Worker that continues redirecting under the claim cannot hold writes, so an update that advances the schema is refused before anything is changed. An unreadable or mixed answer ends the attempt and releases any claim it took. A code-only update needs no bookmark. Keep a full backup for disaster recovery too.

The first update to a release where members see only their own projects also places people: each person joins the projects their recorded work names, and every earlier machine sign-in and unused code ends. This happens once, takes about a minute while writes wait, and is the same on a local server, where `myco server update --target local` does it before the server answers. If it stops, run the same update again: it goes on from where it stopped, and the server does not answer until everyone is placed. Afterwards each machine signs in once with `myco login`; what it captured meanwhile is kept and sent. An administrator checks the result under **Settings › People and machines › Review who is in which project**. A restore of an older backup places people the same way.

Operate a hosted Deployment from one machine at a time. Overlapping commands can leave a Worker serving an incompatible schema, and the Deployment refuses writes until a matching version serves.

If Wrangler reports a migration error, the update checks the live schema before settling the result. Reaching the target confirms the migration was applied, so the update records completion and continues to the Worker. If an accepted release cannot serve, run `myco server update --target cloudflare` on the bound machine when a fixed release is published. The command can move the same attempt forward under its existing write hold, keeping the original recovery point. If the claim has already been released or has yet to be taken, the command starts a fresh update. With no newer release, it resumes the accepted release. A first update by hand installs this machine’s own Myco instead. If that release cannot finish it, run `myco update` when a fixed release is published, then run the same command: it takes over the attempt in the same way. Unattended recovery always resumes the accepted release.

If you choose to go back and the starting schema is still live, run `myco server rollback --target cloudflare`. At an intermediate schema, rolling back requires a Time Travel restore first. If the live schema is unavailable, check `myco server status --target cloudflare` for recovery advice when D1 answers again.

For a code rollback:

```bash
myco server rollback --target cloudflare
```

Bare rollback selects the version observed serving before the latest admitted update attempt, including a code-only update. If that earlier version could not be proved (including older operator records), it refuses and asks for `--version <id>`. Use `wrangler deployments list` to list the versions. For a code-only update it refuses if the predecessor is still serving or the current version cannot be proved. Repeating create clears the saved rollback target.

Rollback requires a Worker version proved to serve the live schema. To rewind a schema change, first run the printed Cloudflare Time Travel command, which restores D1 in place. Then run rollback from the machine that recorded the update. If Time Travel brought back the update's claim, rollback confirms the recorded predecessor and releases the claim. Durable Objects and the external vector index can still contain newer state:

```bash
myco server rollback --target cloudflare
```

A database restore discards writes after its bookmark and does not restore R2 objects. Hosted object deletion retains released bytes for at least 30 days; this cannot recover objects deleted before the retention policy was installed. The hold is 30 days regardless of the Cloudflare plan. See [hosted stored-data retention and database recovery](architecture/hosted-rewind.md) for what remains inconsistent after a database-only restore. Keep the restore output, including its undo bookmark. A complete recovery artifact is separate and may not exist for a hosted Deployment; verify which artifacts you hold and their coverage before choosing full recovery into fresh resources.

### Recover a self-hosted update

Run `myco server update --target local` as the service owner in its Myco home. If the service is down, run this command even while a runner update is pending. It runs a separate copy and checks the service’s release before retiring an unfinished request. If no newer release is available, it tries the same release again. If the release source is unreachable, it can use an eligible local copy that supports the volume’s schema. If startup still fails, run `myco server update --target local` again when a fixed release is published. Reinstalling keeps the selected version.

For a lost operator, retire the old service and stop its update processes. Keep a verified backup and set aside any journal from another volume. If necessary, run `myco server uninstall --target local` as the old owner and `myco server install --target local` as the new one. Run the update, then `myco login ADDRESS` and repeat the update at a terminal to bind.

Only a foreign maintenance claim requires offline repair.

1. Stop the service and all updates. Keep a verified backup. Work in the **Directory** from `myco server status --target local`.
2. Open `sqlite3 myco.sqlite` in that directory. Check the schema and claim before changing anything. Use a release that supports this schema. For a partially migrated database, restore a compatible backup to a fresh home first.

   ```sql
   SELECT key,value FROM schema_meta WHERE key IN ('version','maintenance_claim');
   ```

3. For an abandoned update claim only, substitute its owner and the checked schema below. Leave a `placement` claim for startup. If the claim is unfamiliar or the expected row is missing, stop and verify the copy.

   ```sql
   DELETE FROM schema_meta WHERE key='maintenance_claim' AND json_extract(value,'$.operation')='update' AND json_extract(value,'$.owner')='OWNER' AND (SELECT value FROM schema_meta WHERE key='version')='SCHEMA' RETURNING key;
   ```

4. Exit SQLite and run `myco server update --target local`.

### Release a hosted maintenance claim by hand

Use this procedure if the machine or receipt that owns the claim or an accepted update is gone, or the update directs you here because the live schema or traffic changed unexpectedly.

1. Establish that no Myco update or Wrangler process from this attempt is still running on the machine that took the claim. Stop other operators from making changes while you recover the Deployment.
2. Run `myco server status --target cloudflare`. Check that a single Worker version serves all traffic and that **Schema (live)** matches **Schema (serving Worker)**. If the Worker schema is unknown, verify the version's schema before proceeding. If traffic is split, first put all traffic on the version compatible with the live schema. If D1 is between releases, first use the update's printed Time Travel command to restore the recovery point, then confirm that the matching predecessor serves all traffic. If that command is gone with the machine or its record, restore by time instead, to a moment before the update took the claim: `wrangler d1 time-travel restore DATABASE --timestamp=TIMESTAMP`. That discards every write made after that moment, and it only reaches back as far as D1's Time Travel retention. Check both schema values again after any change.

   If no machine has the operator record, use `wrangler deployments status --name WORKER --json` and `wrangler versions view VERSION --name WORKER --json` with the recorded Worker name and serving version ID. Read `schema` from the serving version's Myco annotation, or establish it from that version's release artifacts. Read D1's stamp directly with `wrangler d1 execute DATABASE --remote --command "SELECT value FROM schema_meta WHERE key = 'version'"`. Continue once you can establish both schemas and confirm they match.

3. In the recorded Cloudflare account, use the Deployment's D1 database name for `DATABASE`. Substitute the matching live schema number for `SCHEMA`.

   ```bash
   wrangler d1 execute DATABASE --remote --command "DELETE FROM schema_meta WHERE key = 'maintenance_claim' AND (SELECT value FROM schema_meta WHERE key = 'version') = 'SCHEMA' RETURNING key"
   ```

4. End the update that machine had accepted, so another machine can bind, update or roll back. The database records updates from schema 909; skip this step on an earlier schema.

   ```bash
   wrangler d1 execute DATABASE --remote --command "UPDATE server_update_requests SET state = 'settled', result = 'abandoned', reason = 'abandoned', next_step = 'Start again.', reported_at = unixepoch() * 1000 WHERE state = 'accepted' RETURNING id"
   ```

   If the machine comes back, it finds the update ended and changes nothing.

5. Run status again to confirm the claim is clear and the schemas still match. If the `DELETE` returned no row and the claim remains, recheck the live schema and traffic before trying again.

## Custom-domain requests blocked before Myco

If login, capture, import or tool calls get an HTTP 403 or HTML challenge instead of a Myco response, check Cloudflare **Security Events** for the request's Ray ID. A 403 alone does not prove a firewall rule blocked it. If those events identify a zone rule, use a narrowly scoped **Skip** rule for the Myco hostname and affected paths. Place it **first**, before the blocking custom rules, and select only the rules Security Events identifies. Keep logging enabled; see Cloudflare's [Skip action](https://developers.cloudflare.com/waf/custom-rules/skip/).

Match only the affected routes: `/auth/` paths for sign-in and device polling, `/api/device/` paths for approval, `/mcp` for tool calls, and `/members/`, `/events`, `/blobs/` and `/import/` for joining, capture and imports. For example, when these routes are blocked:

```text
(http.host eq "myco.example.com" and (
  starts_with(http.request.uri.path, "/auth/") or
  starts_with(http.request.uri.path, "/api/device/") or
  http.request.uri.path eq "/mcp" or
  starts_with(http.request.uri.path, "/members/") or
  http.request.uri.path eq "/events" or
  starts_with(http.request.uri.path, "/blobs/") or
  starts_with(http.request.uri.path, "/import/")
))
```

Extend an exception only when evidence identifies another blocked route. Myco still checks credentials. Retry `myco import` from the affected repository, or resume a 1.4 move with `myco cutover`.

<a id="unsupported-self-hosting"></a>

## Appendix: exposing a self-hosted server (unsupported for beta)

VMs, VPS hosting, Fly.io, Cloudflare Tunnel and Tailscale Funnel are outside the supported beta self-hosting path. Use Cloudflare when other machines or cloud agents need access. A cloud agent cannot reach your laptop's loopback address.

A VM needs persistent storage and a service that stays alive after logout. Fly.io needs persistent volume storage; this guide provides no beta deployment recipe for it. A named Cloudflare Tunnel or Tailscale Funnel can supply a public HTTPS address, but that also requires correct sign-in callbacks and trusted caller-address handling.

For a reverse proxy, stop the local server before editing its record. `myco server status --target local` prints **Directory**; the settings file is **`server.json` inside that directory**, normally `~/.myco/server/local/server.json`. Preserve its other fields. Set `origin` to the public origin, `sourceFrom` to `proxy`, `trustedHeader` to the header your proxy overwrites with the caller's address, and `trustedHops` to the number of trusted proxies (at least 1). The proxy must prevent callers from forging that trusted header and rewrite the upstream Host to a loopback literal at the native listening port. Native serving keeps both loopback families available; the public origin controls sign-in URLs. Register GitHub sign-in for the public origin before starting again. Direct loopback access uses `sourceFrom: "socket"`.

### Plain server image

The plain server image runs the server and keeps its data on a mounted volume. It runs no coding agent. Publish its port on loopback and set `MYCO_BIND=all` so the published port reaches it inside the container. Set `MYCO_ORIGIN` to the address your members use. The image brings the mounted storage up to date before starting the server.

Normal startup requires an existing database at `MYCO_DATABASE`; a missing volume or database is refused. To initialize a new mounted volume explicitly, run `docker run --rm -v <volume>:/data <image> --bootstrap-only` with `MYCO_DATABASE` configured for that mount, then start it normally with the same volume. The entrypoint drops privileges before bootstrapping and exits after initialization. With loopback transport, `MYCO_ORIGIN` must name an HTTP or HTTPS loopback literal. Its authority is the allowed Host, including any published port, such as `http://127.0.0.1:9000` for a host port mapped to the container's port 8787. Proxy transport retains its explicit trusted-source configuration.

An upgrade preserves the configured daily budget and prepares and validates its governor during operator migration. Deployments with an active validated governor continue automatic work within that budget. If activation is refused or remains unverified, the server still starts and capture, reads and manual work remain available; automatic work stays queued under a budget hold. Queue expiry for automatic work begins when activation succeeds; time waiting for activation does not expire that work. Startup reports the activation problem. For a row-count preflight refusal, review `agent.run_retention_days`, allow terminal-run retention to finish, and retry the operator update. Resolve the reported index or preflight problem and rerun the operator update or container migration; successful activation releases automatic work subject to the preserved budget and recorded spend. Existing in-flight attempts are retained and counted, and the upgrade does not reset spending or change the budget value.

Search indexing runs inside the server, including behind a trusted reverse proxy. Agent work needs a separately registered runner, just as it does on a native server. For cloud execution, register a runner on a cloud VM and sign its coding agent in there.

The Compose lifecycle target and harness image are retired. `myco server create --target local` creates a native Deployment. If you already have one, `--target local` selects it even when an old Compose bundle is still held on disk. Keep that bundle and its data until you have chosen how to move them.


### Runtime pins for source development

An explicit `MYCO_HOME` takes precedence. Otherwise a project can select a home with `.myco/runtime.home` and a program with `.myco/runtime.command` only after you approve their values for this local repository on this machine:

```bash
myco member trust-pins --root /absolute/path/to/repository
```

Review both files before approving them. Approval is stored under `~/.myco/project-pin-trust/`, separate from the project and independent of the selected Myco home. If the user home is a Git checkout, approvals live in its protected Git metadata (`.git/myco-project-pin-trust/` for an ordinary home repository), outside versioned working files. Registered Git worktrees share approval for the same values. A different build or home path needs explicit approval; a new clone requires approval even at the same filesystem path. Submodules, separate Git directories and dotfiles repositories are supported. `myco member join` approves an existing same-home pin or publishes a new home pin with its approval. Cutover validates approval destinations before changing registrations and publishes its program pin with approval. A failed approval leaves the prior pin intact. Source installation itself creates no project pins.

An unapproved or unreadable pin is ignored. Capture continues through the machine pin or default home, with at most one warning on stderr. To stop using an override, remove its project pin files. `myco remove --purge` also removes this installation's approvals from the shared user store and preserves other installations' approvals. For an isolated source test, use the absolute build artifact and scratch home variables described in the dogfood-worktree skill.
