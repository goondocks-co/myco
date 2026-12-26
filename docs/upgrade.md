# Move from Myco 1.4

Keep your project history when moving from a 1.4 installation to a Myco 2.0 server.

<a id="updating-myco"></a>

<a id="update-this-machine"></a>
<a id="update-runners"></a>
<a id="update-a-deployment"></a>
<a id="the-update-that-places-people-in-projects"></a>

Already on 2.0? See the [machine](updates.md#update-this-machine), [runner](updates.md#update-runners), [server](updates.md#update-a-deployment) and [project membership](updates.md#the-update-that-places-people-in-projects) update steps.

<a id="upgrading-from-myco-14"></a>

## Moving from Myco 1.4

> Back up your 1.4 home first. Replacing the binary interrupts capture until you finish sign-in and cutover.

Myco 1.4 retains its local service and background updater. Moving to 2.0 hands capture to member hooks; Myco's own work needs a registered runner.

An existing npm-installed 1.4 uses the same managed binary destination. Run the installer with explicit replacement, then complete setup and cutover; the 1.4 updater stays on its own release line. Existing npm-installed 2.x alphas can use `myco update`, which downloads verified GitHub assets directly.

The installer preserves a recognized 1.4 installation unless you explicitly pass `--replace-1.4`. It keeps and refuses an unrecognized binary rather than guessing.

Preview the replacement, then install and start guided setup:

```bash
curl -fsSL https://myco.sh/install.sh | sh -s -- --dry-run --replace-1.4
curl -fsSL https://myco.sh/install.sh | sh -s -- --replace-1.4
myco setup
```

To choose a release phase explicitly, set `MYCO_CHANNEL=beta` or `MYCO_CHANNEL=alpha` on `sh`. On Windows x64, use the PowerShell installer's `-Replace14` option; that Windows cutover path is not yet verified.

Setup detects 1.4 data and agent connections by reading files; it never executes a 1.x binary. It continues from the Deployment and connections already on this machine, asking you to choose when there is more than one possible next step. It helps you sign in to an existing Deployment or create one, previews the cutover, asks you to approve that exact plan and runs the existing cutover operation. Moving to a server that does not hold your 1.4 projects yet, such as one you just created, takes an administrator of that server: see [Projects the server does not hold yet](#projects-the-server-does-not-hold-yet). Each project has its own destination, so one move can cover several Deployments. Sign in to every destination first. Projects with no route require an explicit destination or skip choice. With several signed-in Deployments, setup also asks about projects that would otherwise fall back to the default; without a terminal, pass `--route` or `--skip`.

For an existing Deployment:

```bash
myco setup --join <address> --cutover
myco setup --status
```

For routes across several Deployments, sign in to the other destination before setup:

```bash
myco login <other-address>
myco setup --join <address> --cutover --route <project-id>=<other-address> --skip <other-project-id> --yes --no-runner
myco setup --status
```

Run `myco setup` again to resume. `--yes` accepts a printed first plan; a changed source, destination, skip choice or capture agent set requires fresh interactive approval. `--yes` approves the whole printed plan, including any project it names to be created. Without `--yes`, setup asks again when the preview names a project to create that an earlier approval did not. Capture written during this run’s handover moves too when the projects and destinations are unchanged; setup records the stopped source and reports how many sessions were added. `--no-agents` declines installing 2.0 agent integrations during the handover. `--no-cutover` leaves the migration pending and stops setup before the agents, project and runner steps. Status is strictly read-only. If 1.4 wrote more data after migration, keep its files and run `myco setup --cutover` to review the new plan. Setup names partial imports and remaining work so you can fix the reported problem and rerun. Earlier agent transcripts are optional and are not imported by setup; a move with confirmed history and no transcript pass is complete.

### Manual cutover

For direct control over the move, choose or [create a Deployment](self-hosting.md), then run:

```bash
myco login <address>
myco cutover --dry-run
```

The cutover preview names the old homes, projects, destination for each project, agent settings changes, service handover and copies it would make. Review all of them. Cutover uses a repository's existing connection or a saved destination receipt first. An existing Git repository without a connection or saved route goes to the default Deployment, labelled `(default Deployment; no repository route)` in the plan. Only absent or rootless repositories with no route are refused, unless you give `--route`, `--skip` or `--server`. Sign in to each destination before continuing.

### Projects the server does not hold yet

Each 1.4 project's history goes to the project with the same id on its server. Before the preview, the move asks each server whether it holds that project. If the server is slow, cannot be reached, needs an update or has ended your sign-in, or if the project there is archived, the move stops, says why, and changes nothing. Asking can renew this machine's own sign-in to the server, also in a dry run.

A server you just created holds none of your 1.4 projects. The preview then names each project the move will create there. Setup asks you to approve the plan first; `myco cutover` asks nothing, so run it with `--dry-run` to see the names. The projects are created before your repositories or agent settings change. Each one keeps its 1.4 id, and takes its repository's address unless another project on that server already has it. That happens when the repository already captured 2.0 work there: that work stays in its own project, the 1.4 history goes to a new one, and nothing is merged. The preview names that project when it is active on the server. If it is archived, or takes the address after the preview, the result is the same.

Only an administrator of the server can create these projects. If you are not one, the move stops and an administrator must run it. You can also send the project to another server with `--route`, or leave it with `--skip`. A project id that the server has used before, even for a project deleted since, cannot be used again.

If the server does not create one of the projects, the move stops there. It names the projects it did create, and Myco 1.4, its data and your agent settings are unchanged. If the server's answer was lost or unclear, the message says that the project may have been created. Once the problem is settled, run the command the message prints: it holds the options you gave, so the history goes to the same servers. It carries on with the projects that are still missing. If you give up on the move instead, the projects already created stay on the server, empty.

### Resolve destinations and old folders

Use the project ids printed by the preview:

| Option | Use it for |
|---|---|
| `--route <id>=<url>` | Sending one 1.4 project's history to a signed-in Deployment, including a project whose repository no longer exists |
| `--skip <id>` | Leaving one project's history and spool in place for now |
| `--server <url>` | Choosing a fallback for projects without a repository connection; existing connections still determine their destinations |
| `--import-transcripts` | Optionally import earlier agent transcripts from the configured harness homes for routed projects |
| `--map <old-dir>=<repo-root>` | Attributing agent transcripts from an old or deleted worktree directory to the project connected at the current repository root |
| `--legacy-home <dir>` | Including another 1.4 home |

Guided setup accepts repeated `--route` and `--skip` choices. Use manual cutover for `--import-transcripts`, `--server`, `--map` and `--legacy-home`. Use `--import-transcripts` with `--map` to import from the mapped directories. The `--route`, `--skip`, `--map` and `--legacy-home` options can be repeated for multiple projects, folders or homes; `--server` names one fallback. Quote a mapping containing a trailing `*` to match sibling transcript directories. `--map` attributes transcripts; it does not choose a vault project's Deployment. A project without a usable repository needs `--route` or `--skip`, or an explicit `--server` fallback. A route that conflicts with an existing repository connection is refused; review the connection first.

For example, preview an explicit route and skip before applying them:

```bash
myco cutover --dry-run --route <project-id>=<address> --skip <other-project-id> --import-transcripts --map '<old-dir>=<repo-root>'
myco cutover --route <project-id>=<address> --skip <other-project-id> --import-transcripts --map '<old-dir>=<repo-root>'
```

For a preview that needs no extra options, apply it with:

```bash
myco cutover
```

### Earlier copies on another Myco

If an earlier move also copied history to another Deployment, Myco reports that copy and leaves it alone. After you have reviewed or removed it on that Deployment, acknowledge the copies currently reported:

```bash
myco cutover --dismiss-earlier-copies
```

The same command dismisses what Myco says about [a server a repository sent to before](quickstart.md#3-let-repositories-join). This only stops reporting what is recorded on this machine. It contacts no Deployment and deletes no history. New or changed copies are reported again. Use this separately from a preview or move; only `--legacy-home <dir>` can accompany it.

### What moves, and how to check it

Importing spores and their history from a Myco 1.4 vault requires an admin. An admin must first enable **Allow spore import** under **Settings → Advanced → New repositories and past sessions**; it is off by default, including after an update. Saving a single spore remains available to members. When the Deployment leaves 1.4 spores in the vault by this policy, cutover still completes once sessions and plans have moved, and agent setup proceeds. The vault stays untouched; an admin can enable the setting later and run `myco import --legacy <vault>` on the machine holding it.

Cutover writes backups of changed agent settings and the 1.4 service under `~/.myco/backups/cutover-<stamp>/`, with a `restore.md` containing commands to undo those changes. The installer keeps the executable it replaces. If the service’s 1.x executable is still in place, undo leaves it there. Otherwise, undo restores an identified saved executable at the service’s exact path before starting it, explicitly replacing 2.0 there. Saved copies must agree with the recorded executable identity; a mismatched copy is never restored. If no saved executable can be identified, the instructions list the choices or give a checksum-verified 1.4 reinstall step; they use the recorded version when available and otherwise say to use the latest 1.4 release. Keep that folder and read its recovery instructions before undoing a move. Cutover connects the old project folders, hands agent configuration to 2.0 and stops the 1.4 service. It then copies and verifies each old vault before importing project history. Earlier agent transcripts are imported only with `myco cutover --import-transcripts`, which describes the optional import before it starts. The original vaults stay in place. Copies and imports can resume when you rerun the command.

Receipts in `~/.myco/member/cutover.json` record destinations, verified copies, history import and transcript progress separately. A missing transcript pass is a finished choice: earlier transcripts were not imported. Existing receipts read as complete after updating without rewriting them or running a command, provided history, destinations and capture handover are complete. A partial or refused history import, or a failed or partial transcript pass, is unfinished, even if agent setup succeeded. Resume a transcript pass explicitly with `myco cutover --import-transcripts`. Fix the named problem, preview again and rerun with the same routing choices. If a repository now points elsewhere than its receipt, confirm the new destination with `--route` or leave it with `--skip`.

Setup and status can check an earlier move with its destination. Missing evidence, a timeout or an expired sign-in leaves the move unconfirmed; follow the reported next step and keep the 1.4 files. A completed history import does not claim that earlier agent transcripts were imported. They remain available as an optional, explicit import with `myco cutover --import-transcripts`. If its destination was archived or deleted after history finished moving, Myco reports that state and stops trying to import transcripts there.

Old extra plan folders are reported, not silently copied into machine settings. Add the ones you still want on the machine's page under **Settings › People and machines** → **Change folders** → **Extra plan folders**. Configure the Deployment's models and schedule in **Settings** and register a [runner](runners.md); moving history does not enroll a runner.

Run `myco doctor` and `myco member status`. In the dashboard, check each destination's projects, sessions, spores and plans, then start a new coding session and confirm it appears on **Today**. Keep 1.4 data and the cutover copies until you have verified both history and new capture.

Start a new coding-agent session after moving; an already-open session keeps its earlier Myco connection. For maintaining an installation that stays on 1.4, use the [1.4 documentation](https://github.com/goondocks-co/myco/tree/release/1.4/docs).
