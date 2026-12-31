# Join a Myco

Connect your machine to a team project and find your first session on **Today**. You’ll need a supported coding agent and an invitation. If you already sign in to the dashboard, you can use its address.

Need a server? [Run your own Myco](self-hosting.md). Using 1.4? [Read the migration guide](upgrade.md#upgrading-from-myco-14) before installing.

<a id="install"></a>

## 1. Install

**macOS or Linux**

```bash
curl -fsSL https://myco.sh/install.sh | sh
```

**Windows x64 or ARM64**

```powershell
irm https://myco.sh/install.ps1 | iex
```

Joining and capture need no Node.js. Both installers select an available 2.x release, which may be a prerelease. Check the [platform limits](architecture/platform-packages.md) before installing. Windows support is in beta and the full setup path remains unverified.

> Setup changes the global configuration of installed [capture agents](agents.md). Joining can import earlier sessions. Check [who can read the project](access.md) first.

## 2. Sign this machine in

### If you are new to the team

Ask an administrator to open **Settings › People and machines**, choose **Invite a teammate**, and send you the one-time link it shows. Open it: the page shows which projects you join and what your computer will share, then the install command above and the login command to run on this machine. The login command shows the same text and asks before you join. Answer no and nothing is sent, and the link stays unused. An invitation expires and works once; ask for a fresh one if it is refused.

Tell them which projects you work on, so the invitation can name them. You see only the projects you are in; an administrator can add you to more later. You can still connect a repository no project holds yet: that makes a new project with you in it.

After you join, ask an administrator to choose **Connect GitHub** for your entry on **Settings › People and machines** and send you the connection link. Open it in a browser and connect your GitHub account for dashboard access. Then open the dashboard at your Myco's address.

### If you already sign in to the dashboard

Run this from the repository you want to connect, or from any other folder to set up only the machine:

```bash
myco setup --join <address>
```

Setup guides sign-in, project selection and agent setup. You can run `myco setup` again to resume; it uses this machine’s existing connections and asks which Myco to continue with if needed. Joining does not require you to run Myco's own tasks; decline the runner choice if this machine is only for your coding sessions.

If you only need sign-in and agent setup, use:

```bash
myco login <address>
```

A bare address such as `myco.example.com` uses HTTPS. Use the full address, including `http://` and the port, for a local server.

The terminal prints a URL and a code. Open that URL in a browser already signed in to the Myco dashboard. Check the code and machine details, then choose **Approve this machine**. The terminal waits for approval, so this works over SSH too.

<a id="let-repositories-join"></a>

## 3. Let repositories join

Start a new agent session after setup. Check [agent compatibility](agents.md) for capture locations, context support and known limits.

The first sign-in asks which folders hold the repositories this machine captures by itself, such as `~/code`; press Enter for none. In a script, pass `--capture-folder <dir>` (repeat it for several) or `--no-capture-folders`. With no terminal, or with `--yes`, nothing is asked and nothing is captured by itself.

Git repositories under those folders join the default Myco the first time an agent works in them. A repository joins the project that already holds its Git remote, or creates a project when none does. If that project is one you are not in, Myco says so: ask an administrator to add you. Their **Needs you** list says so too. Change **Folders it captures** on your machine's page (**Settings › People and machines**, **Manage**, **Change folders**) at any time. With no folder, each repository with a Git remote waits in **Needs you** until you connect it.

A connection belongs to the repository, not only to its folder. It follows a repository you rename or move on the same disk, and a new clone in the same folder keeps it. A different repository made in that folder does not get it: it joins like any other. Myco tells the two apart by their Git remote, so for repositories without one, run `myco member leave` before you reuse the folder.

To keep a repository under those folders to yourself, run `myco member leave` in it before an agent works there. Myco then captures nothing of it and tells the server nothing about it, until you run `myco member join` in it.

For a repository elsewhere, run this inside it:

```bash
myco member join
```

Choose an existing project or create one when asked. To choose directly, use `myco member join --project <id-or-name>` or `myco member join --new [name]`. Only Git repositories capture. `myco member status` shows connected repositories and those that are still joining or could not join.

A machine can be signed in to two Mycos, such as your team's and your own. New repositories keep joining the first one; `myco login --default <address>` changes which. A connected repository stays with its Myco, also when you run `myco member join` in it again. To move it, name the other: `myco member join <address>`.

Joining a repository to another Myco moves only what comes next: the sessions it already sent stay on the server it leaves. The command says which server that is and how many of your own sessions are still there:

```text
This repository sent to https://work.example until now. 14 of your sessions are still there.
```

If that server cannot be asked, for example because you are no longer signed in to it, or cannot tell whose every session is, the line has no number and the repository joins all the same. On the earlier server's **Sessions** page you can delete the sessions that are only yours; an administrator can delete any, each on its own page. `myco member status` in that repository (or anywhere with `--all`) and `myco doctor` repeat the line until none of your sessions are left there, or until you run `myco cutover --dismiss-earlier-copies`. Myco names the servers only in a terminal, and tells neither server about the other. Run these commands yourself: an agent that opens a terminal of its own can read the line, and what an agent reads is captured.

## 4. See the session on Today

Start a **new** session in your coding agent and do some work. Open the dashboard at your Myco's address and select the project on **Today**. The session should appear there; **Sessions** lets you open it later. **Knowledge** holds the project's spores, plans and code map.

Capture and learning are separate. Myco's own agent needs a registered runner with a signed-in coding agent before it can learn from sessions. An administrator registers one using the [runner guide](runners.md). For automatic learning, they also turn on **Work without being asked** under **Settings › Agents**. They can run work manually with **Run a task** under **Myco’s work**.

The project switches **Context for sessions**, **Code map** and **Learning** are on by default. A code map and learning from code also need a connected repository. You can see what ran under **Myco’s work**.

## 5. Check the connection

```bash
myco doctor
myco setup --status
myco member status
```

Doctor checks membership, capture, queued delivery, tools, runner state and server reachability. Setup status reports observed progress without changing it. Neither is a replacement for browser approval.

If the server is offline, capture waits on this machine and is delivered when it answers again. To deliver queued capture now, run `myco member drain` from the repository.

If a session does not appear, check that the repository joined, that your agent started a new session after setup, and that the server is reachable. If sessions arrive but no spores appear, ask an administrator to check the runner, schedule and project switches.

## Plugin only

Install Myco from your agent's plugin marketplace, then provide your Myco's address and a project access key when asked. The plugin can read project knowledge and record findings. It carries tools and skills, but no binary or capture hooks. See [External agents](external-agents.md#use-the-plugin). Install the binary and join when you want this machine's sessions captured too.

## Disconnect a repository

Use `myco member leave --root <dir>` to end a repository's connection even if its folder is missing. Sessions already delivered stay in the Project.

If you are not in a connected folder's Project, Myco disconnects its folders and keeps you signed in. This happens when you leave the Project or an administrator takes you out of it, when a server starts to show people only the Projects they are in, and when an administrator is made a member. Each session capturing there gets this notice once. If none receives it, the next session does.

> You are not in this folder's Project on &lt;server&gt;, so Myco stopped capturing here. An administrator can add you: capture then starts again by itself, and what was held on this machine is sent. If the Project was removed, run `myco member join` here to connect this folder to another one. `myco doctor` shows what is held.

`myco doctor` and `myco member status` show how much capture is held. After an administrator adds you, the folder connects again within a few minutes of work on the machine, and Myco sends what it held. Sessions from the time you were disconnected are not captured; `myco member join` in the folder can import them. To discard the held capture when no folder is connected, run `myco member leave --purge --server <url> --project <id>`.

## Leaving a Myco

```bash
myco logout <address>
```

This revokes this machine's member credential for that Myco and removes its local connections. Captured data is kept. Other Mycos and runner registrations remain in place. Agent configuration is updated separately for each agent. If logout reports that it could not finish updating an agent, fix the named file problem and rerun the same logout command, even if the local connection has already been removed. If the server is unreachable, `myco logout <address> --local-only` removes the local connection without revoking the server credential; an administrator can stop it in the dashboard.
