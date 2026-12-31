# Updating Myco

Coding machines, runners and the Deployment have separate update steps. Updating a coding machine does not update the server it connects to.

Moving an existing 1.4 installation? [Start with migration](upgrade.md#upgrading-from-myco-14) before replacing the binary.

## Update this machine

```bash
myco update --check
myco update
myco doctor
```

Myco keeps itself current in the default home. It looks for a new release about once an hour while you use a coding agent, when a helper has enough time to check. After a failed attempt it waits six hours. Run `myco member status` or `myco doctor` to see when it last checked and what happened.

Automatic member updates are on by default. To turn them off or back on:

```bash
myco update --automatic off
myco update --automatic on
```

These commands save the choice for this installation without running an update. Turning updates on checks for an update at the next coding session with enough time. When off, `myco member status` and `myco doctor` show that choice; the helper records a skipped check about once an hour without contacting the release service. Manual updates still work. A missing or unreadable setting means on; doctor reports an unreadable setting.

A member installation runs no member update timer or local service. Automatic replacement also skips a non-default `MYCO_HOME`, a runtime pin selecting another binary, or a development build. `--skip-binary` applies only to the manual command.

`--check` reports availability without replacing the binary or changing agent setup. `myco update` verifies the download, replaces the installed binary and refreshes global agent configuration, even when the binary is already current. Read its result for any remaining step, then start a new coding-agent session. Doctor checks the connection and setup and reports cached update information.

Binary updates support macOS, Linux and Windows. Myco checks the downloaded version before and after replacement and keeps the previous binary beside the installed one. If the replacement fails its check, the result says **update rolled back** and names the restored version. A version that failed verification is skipped on later automatic or channel updates; `myco update <version>` retries it explicitly and clears the failure after success. If an earlier version cannot be removed, the result names the retained file and why it was kept.

On Windows, if `myco.exe` is missing after an interrupted update, run `move "<bin-dir>\myco.prev.exe" "<bin-dir>\myco.exe"` or rerun the installer.

A development build or a runtime pin selecting another binary reports **binary update skipped**, with its reason. `myco update --skip-binary` explicitly keeps the binary and still refreshes agent setup. Automatic updates also skip non-default Myco homes; a person can update an installation using `MYCO_HOME` or `MYCO_BIN_DIR` as usual. If another update is running, Myco says so.

Agent setup runs after the binary step, including a skipped update or rollback. When another Myco home manages this machine's agent configuration, its global hooks, MCP entries and skill links are preserved. To explicitly transfer responsibility to this home, run `myco update --claim`. `--check` never takes responsibility or refreshes agents.

### Choose a release channel

A machine follows one release channel: `myco update`, automatic updates and an installed runner all use it. To change it for good, open **Settings › People and machines**, choose **Manage** on your machine, and pick a **Release channel** under **Its updates**. The machine takes the change when an agent next works there, or within about 15 minutes if it has a runner that is not busy. Or run this on the machine, which changes it at once:

```bash
myco config set update.channel beta
```

**Stable** selects stable releases; **beta** includes beta and stable; **alpha** includes alpha, beta and stable. Channel updates choose the newest eligible version and keep your current build when the available one is older. An explicit `myco update <version>` can step back to an older eligible version. To stay there, run `myco update --automatic off`; otherwise automatic updates will move this machine forward again.

To use another channel for one update:

```bash
myco update --channel beta
```

The machine goes on following the channel it had, and the command says how to keep the other one.

The installer picks the channel only until you choose one: a fresh install takes an available 2.x stable release, then beta, then alpha when no later release phase exists. Running it again with `--channel` is a choice too: it replaces the machine's channel, and an older change waiting on the dashboard cannot override it. Running it again without `--channel` installs from the channel recorded at install; updates then follow the chosen channel and never downgrade.

## Update runners

Installed runners check for releases and update themselves on [the machine's release channel](#choose-a-release-channel), **as soon as the running job has finished** and before they take another. In **Runners**, an owner or administrator can open a connected runner's machine and choose **Update … now** when it reports an available update, or **Check … for an update now** to have it look for one. If there is a release the runner can take, a running job is stopped at once and starts again by itself after the update. If there is none, the job goes on and the page says why once it has ended. The page shows its version, channel and last update result.

A runner can work with an older release if the server supports its protocol and stored data format. By itself a runner updates no further than the release its server runs, and follows soon after the server is updated. A machine that runs for several servers follows the oldest one, until its runner has not reached that server for a week. A server that names no release, such as a source build, holds nothing back; a runner that finds it can take no work from such a server goes back to its previous release after five minutes.

When only a release beyond that limit is newer, **the server goes first**. On the machine that also keeps the server up to date, `myco update` asks whether to update the server now, and then updates this machine and its runner in the same run. If you say no, or the server update doesn't finish, this machine stays as it is and Myco names the next command. Where it keeps two servers up to date, it asks about each in turn and says which one was updated and which was not. On any other machine, with `--check`, or where there is no terminal to ask on, it names the command that updates the server and changes nothing.

`--ahead-of-server`, on `myco update` or `myco runner update`, updates a runner's machine without its server. If the runner then needs a newer stored data format or protocol, it takes no work until the server is updated.

An installed runner on the same machine keeps updating between runs even when automatic member updates are off.

On the runner machine, `myco update` updates the runner too. If a job is running, it says which one and since when, and the update starts when that job is done. `myco update --now` stops the job and updates at once; the job starts again by itself. If the runner is already updating itself, `--now` says to which release, waits up to 90 seconds for it and says how it ended. If the release isn't installed by then, the command ends with an error status, and the update goes on by itself. For checks and recovery details, see [Update a runner](runners.md#update-a-runner). On a machine that both captures and runs tasks, an update handoff can leave agent refresh pending; finish with an interactive `myco update` or `myco member provision --refresh` after the handoff.

## Update a Deployment

An update from schema 101 or earlier to schema 104 or later refuses `thin_learning_stepping_stone_required`: Update to 2.0.0-alpha.13 first (schema 103), let in-flight learning runs finish or lapse, then update again. New empty Deployments can be created directly. Recovery can migrate a verified private staging copy directly; it refuses in-flight extraction before applying the pause migration and checks drain admission before publication.

If an update from schema 102 or 103 refuses `thin_learning_not_drained`, let in-flight learning runs finish or lapse under the current version, then retry. These preflight refusals leave the database at its original schema version. `thin_learning_pause_required` means the learning pause marker is missing or invalid; restore the valid Deployment state before retrying.

**From the dashboard**, an administrator opens **Health › Server updates**. It shows the release the server runs, its channel, and when the machine that updates it last looked for a new one. That machine looks every 15 minutes while it is in use: while its runner works, or while someone uses a coding agent on it. With automatic updates on, it starts the update when it finds a newer release. If you cancel an automatic update, the same release isn't asked for again for a day. To have it look now, choose **Look for a new release**; with automatic updates on, it also installs what it finds. Changing the server's channel asks for the same. The machine hears it at its next contact, and a release it finds can then be installed with **Update now**. A release that is no longer published stops being offered at the next look. If the machine isn't in contact, or doesn't pick up requests from the page, the page gives the command to run on it instead.

**On the machine that updates the server**, run the command for its target. It fetches the newest release on the server's channel itself, whichever version this machine runs, and a runner on the machine follows:

```bash
myco server update --target local
myco server status --target local
```

For Cloudflare:

```bash
myco server update --target cloudflare
myco server status --target cloudflare
```

If that machine is also a runner, `myco update` leads you through both, [the server first](#update-runners). A self-hosted server that runs in a terminal without an installed service takes the release installed on its machine: update the machine first, with `myco update --ahead-of-server` where it is also a runner.

Take a verified full backup before a local storage-format change. Cloudflare saves a D1 Time Travel bookmark before advancing an existing database's schema; a Worker rollback alone leaves that database unchanged. Follow [Update and recover an update](recovery.md#update-and-recover-an-update) for bookmarks, rollback and full recovery. After updating, check dashboard sign-in, new capture and runner contact.

### What an update does with running jobs

An update never waits for the work queue to empty. When it changes how the server's data is stored, it stops the jobs that are running and pauses writes in one step:

- **Someone asked for it**, with **Update now** or `myco server update --target cloudflare`: running jobs stop at once.
- **It started by itself**: running jobs get three minutes to finish. Any still running are then stopped.

Stopped jobs start again by themselves after the update, even when the update fails. The stop doesn't count toward the three interruptions after which Myco gives up on a job, and **Myco's work** says a server update stopped them. A job you cancelled doesn't come back. Other updates stop no jobs. If the jobs can't be stopped, the update doesn't start and they carry on. **Health › Server updates** shows how many jobs are running before you choose **Update now**.

A server on a release before 2.0.0-alpha.30 can't put its jobs back in the queue, so updating from one still waits up to four minutes for them to finish.

On a self-hosted server, an update restarts the service, and running jobs carry on once it answers again. If the stored data changes and the restart takes so long that a machine loses its job, that job goes back in the queue the same way.

After an update that adds a tool, start a new Codex session. A connected Codex session keeps the tool list it read when it started, and a call for a tool that list does not name is refused by Codex before Myco sees it. Connections made before this release still need one reconnect.

### The update that places people in projects

From this update on, a member sees only the projects they are in. Admins still see every project. The first time a server with people on it takes the update, Myco puts each person in the projects their recorded work shows, which takes about a minute. Machines keep what they capture until it is done.

Afterwards:

1. Open the dashboard. **Today** says how many people were placed. Choose **Review** to see who is in no project, and add them before they sign in again.
2. Run `myco login <address>` once on every computer that uses the server. What it captured since the update is then sent.
3. Issue invitations and sandbox links again. Those made before the update no longer work.

Runners, access keys and the dashboard's own sign-in carry on as they were.

Telemetry keys keep working, but a key's reports now land only in projects that the person who made the key is in. This holds for admins too, who otherwise see every project. If a launcher's reports stop showing in a project, add the person who made its key to that project.
