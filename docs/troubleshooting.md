# Troubleshooting

Start with these commands. Run the last one from the repository whose capture you are checking:

```bash
myco doctor
myco doctor --all
myco setup --status
myco member status
```

Doctor checks this machine's memberships, server reachability, agent setup, delivery and runner records. From a connected repository it also checks authenticated project access. A local credential that has not expired is not proof the server still accepts it. The default report leads with the attention count, summarizes connected repositories and agents, and shows capture waiting and recent capture losses before the other checks. Only passed areas appear under **Also checked**. **Not verified** and the closing count name checks that could not verify runtime behavior. Use `myco doctor --all` for every check, including configuration paths, context and Myco home; its **not checked** rows say what remains unverified.

Capture waiting is normal while a session is open. Doctor warns when events remain beyond the helper's two-minute deadline and short linger while their Deployment answers, or when undelivered transcripts have been quiet for two hours (the default session idle-close period). Ended sessions get the existing 15-minute tail allowance. A transcript is sent when its turn or session ends and, while a turn runs, five minutes after the session last sent one; its first bytes, and all other capture, go at once. Transcript bytes waiting for that are up to date and are not counted as waiting. The helper follows agent activity: it stays for a send that is due and for a turn still running, and exits once the session has been quiet for 15 minutes; it is not a resident uploader. A warning names the affected repository and its drain command. Requests from unconnected folders are informational: `--all` shows retained counts and the three busiest folders, without suggesting that those requests were lost capture.

Setup status reports observed progress without changing it or contacting the server. It is useful after an interrupted setup. Neither status command repairs an installation; follow the action named by each row.

## Read the status rows

| Doctor row | What to check |
|---|---|
| Myco connection / Sign-in (`Membership`, `Memberships`, `Credential` under `--all`) | The address, member sign-in and whether the credential can renew. Sign in again if it has ended. |
| Default Myco | Which server new repositories join. If none is selected, choose with `myco login <address> --default`; this approves the machine again. |
| Deployment / Project access | Whether the server answers, and whether this repository's credential reaches its tools. |
| Server health | What on the server needs you, by name: for an administrator the whole server, for anyone else their own machines. Run `myco open` and see **Needs you**. |
| Repository / Repositories | Where each connected folder sends its sessions, or why it is left unconnected. |
| Agent setup / Capture (`Setup` under `--all`) | Whether agent hooks, skills and tool entries are current, and whether capture actually ran. |
| Capture waiting / Capture losses (`Capture backlog`, `Refusals` under `--all`) | Sessions with events or transcripts awaiting delivery, their oldest activity, and recent recorded losses or refusals. Counts cover seven UTC calendar days including today; earlier undated totals appear only as historical notes under `--all`. |
| Runner / Runner service / Runner offer | Registration, service state and which agents the runner last offered. |
| Earlier history / Myco 1.4 (`Migration` under `--all`) | Whether old history and capture have handed over. Follow [Moving from Myco 1.4](upgrade.md#upgrading-from-myco-14). |

In setup status, **Deployment creation** describes the operator record or local volume, **Owner account** describes owner linking, and **Serving** describes the local serving process. Hosted owner linking remains unchecked in status because its operator login can renew credentials. **Signed in** and **Sign-in credential** describe local records, **Agent hooks** describes provisioning, and **Repository** describes routing. **Deployment** and **GitHub sign-in** need `--check-remote` for fresh network checks. **Runner**, **Runner service** and **Runner agents** describe the separate runner journey. **Capture** groups backlogs, hold-offs and refusals. Resume owner setup with `myco setup --create cloudflare` or `myco setup --create local`, a join with `myco setup --join <address>`, or a runner with `myco setup --runner <address>`. Bare `myco setup` resumes saved choices and observes progress again.

## Installing

If the installer says it found no Myco 2.x release, it installed nothing. Check the [releases page](https://github.com/goondocks-co/myco/releases). If it finds Myco 1.4 and stops, follow [Moving from Myco 1.4](upgrade.md#upgrading-from-myco-14) rather than replacing it before planning the move.

The Windows x64 installer selects 2.x releases too, but the 2.0 Windows path remains unverified. See [Join a Myco](quickstart.md) for the supported installation path.

## Signing in

### The invitation is refused or the machine's sign-in ended

An invitation works once. `enrollment_used`, `enrollment_expired` and `enrollment_revoked` mean you need a fresh one; `enrollment_unknown` can also mean an incomplete link, or one issued before a server update that ended it. `sharing_unaccepted` means this Myco is too old to show what joining shares: run `myco update`, then the same command again. `sharing_changed` means that text, the server's terms or the projects changed after you read them: run the command again. `server_outdated` means the server needs an update from its administrator first. These three leave the invitation unused. For an unreachable server, restore connectivity or correct its address first.

Ask an administrator to use **Settings › People and machines › Add a machine**, with **For** set to your existing member, then run the login command it shows. If you already sign in to the dashboard, you can instead run `myco login <address>` and approve the machine in your browser.

If you see `identity_claimed`, this machine already belongs to a member of that server. Ask for a link for that existing member. Removing a member does not transfer their machines to someone else.

### Signed in to the wrong Myco

Check the addresses in Doctor and the repository routes in member status. To leave one server:

```bash
myco logout <address>
```

This revokes this machine's member credential and removes its local connections to that server. Captured history stays on the server. Other memberships and runner registrations remain. Logout updates each agent independently. If it reports that agent configuration was not fully updated, fix the named file problem and rerun the same logout command. You can retry after the local connection has already been removed.

If the server is unreachable, `myco logout <address> --local-only` removes local connections without revoking the remote credential. Ask an administrator to stop that machine's access in the dashboard. Then sign in to the intended server and reconnect the repository.

## Capturing

### A repository is not captured

Only Git repositories capture. Repositories under **Folders it captures** (the machine's page, **Change folders**) join the default Myco when an agent works in them. A machine captures no folder by itself until someone names one, at its first sign-in or on that page. `myco doctor` and `myco member status` say which folders it captures.

For a repository elsewhere, run `myco member join` inside it. If no project holds its remote and **Create a project for it** is off, an administrator must connect it. Doctor and member status show repositories still joining or left unconnected.

### An agent captures nothing

If Doctor reports missing or stale agent setup, repair the entries with:

```bash
myco member provision --refresh
```

To set up just one agent, use `myco member provision claude-code`, substituting the agent you use. Start a **new** agent session afterward. See [Agents](agents.md) for the six capture agents and their configuration locations. Plugin-only access has tools and skills, but no capture hooks.

### Sessions are waiting to be delivered

Capture waits on the machine when the server is offline. Member status shows queued events and acknowledgements. After restoring connectivity, send the queue now:

```bash
myco member drain
```

Use `myco member drain --all` for every connected repository on the machine. For a retained destination that no repository currently connects to, use the exact `myco member drain --server <address> --project <id>` command Doctor names. If events are refused, read `myco logs` and resolve the named refusal. Repeating a terminal refusal unchanged will not fix it.

When several people use one computer account, each person's capture is sent only while they are signed in. `myco member status` and `myco doctor` say how many sessions wait for another person, on which server, and until what date they are kept. There is nothing you need to do. Myco sends them after that person signs in with `myco login <address>`. A machine that joined with a token given by hand (`myco member join --token-stdin` or `--token-env`) or one set in the environment cannot say whose it is, so it does not send sessions captured under a person's own sign-in. If they are yours, run `myco login <address>`.

When Myco cannot tell who captured a session, because its record on this machine is damaged or the sign-in could not be read at the time, it keeps the session here and sends it for nobody. `myco doctor` says how many there are. If they are all yours, sign in with `myco login <address>` and run `myco member claim --server <address>`. If they are not, leave them.

Recorded payload, plan and damaged-record losses describe history: provisioning or draining cannot recover those missing bytes. Their dated counts clear from Doctor after seven UTC days. Inspect `myco logs` from a connected repository, or use `myco doctor --all` to locate the retained destination's local logs. An unavailable transcript can resume delivery when its file becomes readable. Loss accounting failures are reported locally and do not stop delivery.

For a bug report, `myco member export` emits delivery and connection diagnostics without tokens or captured content. Review the output before sharing it.

## Nothing is being learned

Captured sessions and agent work are separate. Check these in order:

1. **Runners:** an administrator has explicitly registered and approved a runner, it is running, and **Settings › Agents** shows an agent that can run there; **Test now** on its row tries it. Member login and server startup do not start a runner.
2. **Settings › Agents › Work without being asked:** turn it on for automatic learning. It starts off. You can also use **Myco’s work › Run a task** manually.
3. **Project settings › What Myco does here:** **Learning** must be on for learning and **Code map** for maps. All three project switches start on, but an administrator may have opted out.
4. **Project settings › Repository:** connect the repository for code maps or learning from code. Automatic maps follow the project’s **Code map** switch while **Work without being asked** is on.

Open the run under **Myco’s work** for its result or reason for waiting. Large initial histories ramp at two automatic learning runs a day; runs of one task default to two at once across projects. A task can read material and find nothing new worth keeping. See [How Myco learns](how-myco-learns.md).

If a manual start reaches the member's daily limit, the dashboard says so and starts nothing; earlier starts stop counting 24 hours after they were made. The default is four starts of each task per member in a rolling day across projects. An administrator can change that allowance in [Configuration](configuration.md#starting-work-by-hand).

## Checking a runner

On the machine registered to run work:

```bash
myco runner status --server <address>
myco runner doctor --server <address>
```

Check registration, recent contact and the agents offered or withheld. A running process alone does not prove an agent can take a task. The runner uses agents already signed in on that machine. For registration and operation, see [Runners](runners.md).

## Cloudflare returns 403

If login, capture or tool calls receive an HTML challenge instead of a Myco response, ask the server's operator to check Cloudflare security events. A WAF or bot challenge can reject non-browser clients before Myco sees the request. Follow the WAF guidance in [Run your own Myco](self-hosting.md#custom-domain-requests-blocked-before-myco), then check Doctor again. Reinstalling capture hooks does not resolve a challenge at the server's front door.

## Removing Myco

Leave each Myco while it is reachable, so the machine's member credentials are revoked:

```bash
myco logout <address>
```

If this machine also runs work, remove its runner service separately:

```bash
myco runner uninstall --server <address>
```

This retains the runner's registration. An administrator can stop its access on **Runners**. If this machine hosts a local server as a service, stop that service separately before removing the install:

```bash
myco server uninstall --target local
```

Stopping the service keeps its data. Coordinate with the people who use that server before stopping it. A foreground server is stopped in its terminal.

Then remove Myco's global agent entries, skills and service wiring:

```bash
myco remove
```

The command asks for confirmation and keeps captured data by default.

`myco remove` unregisters this home's member integrations and worker/runner services while preserving data. `--purge` deletes only the named 2.0 entries: `member/`, `skills/`, `bin/`, `install.json`, `runtime.command`, `runtime.home`, `logs/`, `runner/`, `worker/`, `installer-audit/`, `setup.json` and `last-update-check.json`. It preserves 1.4 files, their cutover receipt, `backups/cutover-*` and unknown entries, prints what remains, and removes the home directory only when empty. The confirmation lists each deletion. Purging a custom home requires a valid `install.json`; the default `~/.myco` home is also admitted. A membership alone does not authorize deleting generic directories such as `bin/` or `logs/`. The home is checked again after confirmation and deletion uses its unchanged canonical path. Purge refuses the user home, its ancestors, filesystem roots, the current directory and symlinked homes.

A home holding `server/` or a Cloudflare operator record refuses purge unless you also pass `--allow-deployment-loss`. Back up the Deployment first; the override admits deletion of `server/`, including its data and operator records. An installed native Deployment service blocks purge even with the override: run `myco server uninstall --target local` first. After `myco cutover` reports the move complete, check retained 1.4 backups before deleting legacy files by hand. In every other migration state, keep those files and run `myco setup --cutover` to resume the guided move, or `myco cutover --dry-run` to preview the manual path.

### A project runtime pin is ignored

Project `.myco/runtime.home` and `.myco/runtime.command` files need approval on this machine. A clone's files do not carry that approval. Check the paths and values, then run `myco member trust-pins --root /absolute/path/to/repository` to approve them. Approval lives in `~/.myco/project-pin-trust/`, or in protected Git metadata when the user home is a checkout. Registered worktrees share approval for the same values; different values and new clones require approval. Run the command from a subfolder to approve the nearest project pins, or name the project with `--root`. A folder with no project pins reports that fact as an error. Join also approves an existing same-home pin. Cutover publishes its pin and approval together.

Until approval matches, hooks ignore the project pins and continue through the machine pin or default home. A warning is emitted at most once. Remove the project pin files to return to machine defaults. See [runtime pins for source development](self-hosting.md#runtime-pins-for-source-development).
