# Runners: where Myco's work runs

A runner is a machine you choose to lend a signed-in coding agent to Myco. The Deployment stores sessions and queues work; registered runners claim that work and carry it out. A coding machine can capture sessions without being a runner. Running a Deployment does not enroll its host either.

Use a machine that can reach the Deployment and stay available long enough to finish tasks. For a loopback Deployment, use the same machine. For Cloudflare, a runner can be elsewhere. Agent sign-ins use the runner machine by default; its registration is separate from a member's sign-in and does not enable capture.

## 1. Sign in to a coding agent on the runner

Install a supported coding agent, such as Claude Code, Codex or OpenCode, and complete that agent's normal sign-in **on the runner machine**, under the account that will run the service. A login on your laptop does not sign in another machine. Check that the agent can actually run work with your subscription or provider access.

Once the runner is registered, open **Settings › Agents** and give Myco an agent and a login. Each one is tested on a runner before it is saved. Myco uses the first on the list that can run; when it can't, work moves to the next by itself and moves back when the first can run again. Merging notes and merging plans always use Claude Code. **Change** on a row sets the model for each job size; Claude Code and Codex have defaults, OpenCode needs a model for each size that tasks use. A listed model alone does not prove access or available quota.

A runner runs as a background service. A sign-in kept on its machine can stop working there while a terminal still looks signed in; **Settings › Agents** and **Needs you** say so. A login Myco holds itself does not depend on it: choose **New login** on the agent's row. If a runner is busy when you test a login, the test waits for up to 15 minutes; after that the page says the runner was busy, and you test again.

Codex installed by its own installer, which puts its release folder inside Codex's login folder, runs as it is. Any other install that overlaps the login folder is refused, and the runner says so instead of offering Codex.

On Windows, Codex needs Windows 11 24H2 or later with current updates: only there can it keep a job to the files Myco gives it. On an older Windows the runner says so and offers its other agents.

## 2. Register and start it

Install the Myco binary using the [installation steps](quickstart.md#install), then run:

```bash
myco runner register <address> --name <runner-name>
```

Use the full `http://127.0.0.1:8787` address for a local Deployment. A bare hostname uses HTTPS. Registration prints a device approval link and code and waits; it works over SSH without a browser on the runner. Open the link in a browser signed in to the dashboard as an owner or administrator. Check the code, runner name and machine, then approve.

Each runner has a name of its own. If another runner has the name, the approval page says so and offers **Ask for another name** instead of registering. The terminal then names the two ways on: `--replace` when it is the same machine registering again, or `--name <another>`. `myco setup` asks for another name and carries on. A removed runner's name is free again. On a machine that is still registered, `myco runner register <address> --replace` keeps its name, so it needs no `--name`.

Start the enrolled runner's per-user service:

```bash
myco runner install --server <address>
myco runner status --server <address>
myco runner doctor --server <address>
```

The service starts at login and uses this account's agent sign-ins. Status shows registration, service, contact and offered agents; doctor diagnoses what prevents it from running. To run in a terminal instead, use `myco runner run --server <address>` and stop it with Ctrl-C. One runner serves a given Deployment per machine; a second executor waits for the first to stop.

## 3. Check its machine page

Open **Myco's work › Runners** in the dashboard. Each runner is one row with what it is doing or last did; **Its machine** opens the machine's page, which shows whether it is working, whose list of agents it uses, its runs in the last 24 hours, the version and release channel it reported and update results. Open **Details** there for agent sign-in reports and model information. If it is not ready, check its reported reason and run doctor on that machine.

Each runner has its own card on its machine page. An owner or administrator turns its **runs Myco’s work** switch off to let its current task finish while it takes no new work, and on again to resume. **Remove … as a runner** revokes that runner’s authority immediately and preserves capture and any other runner on the machine. A running runner stops when it hears it was removed. Unfinished work can retry on another runner after its assignment expires.

On the runner machine, run `myco runner status --server <address>` to check its registration. Run `myco runner uninstall --server <address>` to stop and remove its service and clear the local registration and credential once the server confirms removal. While the runner is still registered, uninstall removes only the service. To enroll the machine again after clearing the old registration, run `myco runner register <address>` and have an owner or administrator approve its code.

## Use a login Myco holds

For a machine without a sign-in of its own, install the agent and register the runner. Then in **Settings › Agents** give the agent **a Claude subscription** token, **a ChatGPT plan** or **an API key**. Myco tests it on the runner, stores it on the server and hands it to a runner with each job. Every runner that uses the server's list uses it.

An API key is billed for use, and is never reached without your yes. If a login stops working, work moves to the next agent on the list, or waits when there is none.

To let one runner work differently, open its page and choose **Give … its own list**. It starts as a copy of the server's list. **Use the server’s list** returns it.

## Let Myco work

The project switches **Context for sessions**, **Code map** and **Learning** are on by default. A connected repository is also needed for code maps and learning from code. These switches do not turn on the Deployment's schedule: in **Settings › Agents**, turn on **Work without being asked** for automatic work. Use **Run a task** under **Myco’s work** for a manual start, and check its result there.

By default, **two runs of the same task can run at once across all projects**. Change **Runs of one task at once** under **Settings › Advanced › Pace**. Work past a concurrency limit queues until capacity is available. Adding runners does not override the limit. Daily task ceilings are separate: reaching one holds off another start until a later scheduling check.

### The first-extraction ramp

A large first import is learned gradually. When initial eligible history exceeds one extraction batch, automatic learning starts with a limit of **two runs per day per project**. The ramp ends when that initial history is processed or its active window expires (14 days by default). Later sessions do not extend the initial-history window. This daily ramp is separate from the two-at-once concurrency default.

Check **Myco’s work** to see completed runs and why further work is waiting. Sessions can already be visible while learning is still catching up. Small histories and projects that have already processed prompts do not need the ramp.

## Update a runner

Installed runner services check for eligible releases about once an hour, and at once when their server moves to a newer release. A runner that finds one finishes the job it has, updates, and only then takes another, so a full queue never holds an update back.

To update at once, open the runner's machine from **Runners** and choose **Update … now** when an update is available, or **Check … for an update now** when none is known yet. A runner with a job hears this within about half a minute. If there is a newer release it can take, it stops the job, updates and starts again. If not, the job goes on, and the page says why once it has ended. The page names the job before you choose. A stopped job goes back to its place in the queue, and starts again by itself on any runner. The stop doesn't count toward the three interruptions after which Myco gives up on a job. **Myco's work** says that a machine's update stopped it. A runner on a release from before this finishes its job first, and the page says so.

The page reports checks, availability, health verification and the last result.

A runner by itself goes no further than the release its server runs, and follows once the server is updated. `myco runner status` names that release. [Update runners](updates.md#update-runners) says how to go ahead of the server and what happens then.

On the runner machine:

```bash
myco runner update --check --server <address>
myco runner update --server <address>
myco runner update --now --server <address>
```

Without `--now`, the update waits for the running job, and the command names that job and says since when it runs. With `--now`, the job is stopped, and it and everything it started have ended before the binary is replaced. Nothing is stopped unless there is a release to install: when the newest one is installed already, the releases can't be read, or the version you name is older, isn't published or isn't on the machine's release channel, the command says so and the job goes on. When several runners on a machine share one Myco, the first update installs the release and `--now` starts the others again on it. When the runner is already updating itself, for instance right after its server, the command waits up to 90 seconds for that update and says how it ended. If the server can't take the job back at that moment, the update goes on and the job starts again a few minutes later.

The updater verifies the release before replacement and checks authenticated contact after restart. A failed handoff restores the previous binary. A failed release can be blocked temporarily; the page shows the reason and expiry. **Clear block and update** or `myco runner update --server <address>` requests a retry. A foreground runner using another executable refuses service updates.

Members update on demand with `myco update`. If the same machine also captures sessions and its runner handoff leaves agent refresh pending, run interactive `myco update` or `myco member provision --refresh` afterward. See [Updating Myco](updates.md).

## Retire a legacy worker

Workers that signed in with a member credential are retired. If `myco doctor` finds an installed legacy service, remove it with `myco worker uninstall --server <url>`. Then register and install a runner to take work on that machine.
