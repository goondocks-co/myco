# Configuration

An administrator changes server settings in the dashboard. Each member sets their own machine's capture folders there too. Changes apply through the server; you do not need to hand-edit a configuration file on every laptop.

## Settings

**Settings** has eight sections for the whole server. The first seven hold the few things an administrator decides; everything else is under **Advanced**, with defaults that work untouched.

### Agents

**Who does Myco’s work** is one list of coding agents, each with the login it uses. Myco uses the first one that can run. If it can’t, work moves to the next by itself, and moves back when the first can run again. A notice above the list says when that happened, why, and what waits. Titles count too, where an agent writes them.

- **Add a backup** (or **Choose an agent** on an empty list) asks which agent and which login, then tests it on a runner: the agent is there, the login is accepted, and a small real job finishes. Only a login that worked is saved. An agent no runner in contact has can’t be chosen, and the page says why.
- A login is **a Claude subscription** (a token from `claude setup-token`; lasts one year), **a ChatGPT plan** (Myco signs in on the runner by itself: you open a page and enter a code), **an API key** (billed for use), or **the sign-in already on the runner** (nothing to enter; it stops when that sign-in ends). Myco asks for your yes before work can reach an API key. It can’t tell how an account is billed: an account on a plan can also be billed for use.
- **Change** on a row holds **Use a different login**, **Test now**, **Remove** and the model for small, medium and large jobs. With no model chosen, Claude Code and Codex use Myco’s choice for the job size. The arrows change the order. **Undo** takes back the last change.
- **New login** appears on a row whose login stopped working. The new one takes its place on the list and keeps its models.

An entry reads **Not tried yet** until it has been tested or has done a job. A login whose end is known says so from 30 days before. With several runners, a row names them only where they differ.

**When it works, and how much** holds **Work without being asked** and the **Daily budget**, each saying who changed it and when; the budget also says what was spent in the last 24 hours. Work without being asked starts off; finished sessions get a title and summary either way. Work started by hand is never held by the budget, and its spend counts.

**Where it runs** lists each registered runner: what it does now, what it last ran, whether it needs an update, and whether it uses this list or has one of its own. **Manage** opens that runner’s page, where it can be given its own list and returned to the server’s. **Add a runner** shows the commands to run on the new machine. Adding an agent to the list does not register a runner.

### People and machines

**Who can sign in?** lists each person with their role, how they sign in and how many machines write for them; **Manage** holds renaming them, connecting their GitHub account, adding a machine for them, the projects they are in, changing their role and removing them, and **Invite a teammate** adds someone to the server and to the projects you pick. **What this server's machines share** is the text each new person accepts before joining, and **This server's own terms** adds up to 2,000 characters of text or a link to it; it is empty until you write some. A member sees only the projects an administrator added them to or that they created. **Open invitations** lists links nobody has used yet. **Machines** lists every machine (a member sees their own): what each captures, whether it is also a runner, and what it is doing, with **Manage** opening the machine's page and former machines folded below; **Add a machine** makes a sign-in link. Transferring ownership and claiming raw data with no recorded uploader are under **Advanced › Owner actions**.

### Repositories

**What can Myco read?** is one row for this server's GitHub App: which App it is, who owns it, which accounts it is installed on and whether it works, with **Test** and **Install on another account**. Until every setup step is done, the setup checklist is open under the row; afterwards it stays folded there with the accounts approved here.

**Projects and their repositories** lists every live project, most recently active first, with its repository and branch, or **Connect**, which opens that project's **Repository** setting. The first five show; **Show all** shows the rest. Where projects have no repository, Myco can propose the repository named like each one.

### Titles and search

**Quick jobs** (session titles and summaries) are **Answered by** one of the answerers this server offers: Cloudflare's included model on a Cloudflare server, **Anthropic** or **OpenAI** (Myco knows their addresses; each needs that provider's API key listed under **Connections**, and a choice of its listed models), **My own model address** (any OpenAI-compatible address, its model name and an optional key), or, on a local server, **A runner's agent**. The words under the choice say what it costs and needs.

**Search** sets the embedding provider and model that finding things by meaning reads with. Cloudflare servers default to Workers AI, a local server matches words until one is configured, and changing the model rebuilds search in the background while it stays available.

### Decisions

Myco makes some small judgments with a decision model: a small, fast model that answers a yes-or-no question about a text. Three are made this way, each with its own switch. Until you choose, each is on only where a **TypeSafe key** is stored.

- **Choose the notes a prompt gets**: when a person writes a prompt, Myco checks the first ten notes and plans search finds for it, and gives the agent up to two that will help, or none. Only Jev is asked. Where it can't answer in time, and in a session that another session started, notes are picked by closeness.
- **Put the best search result first**: when you or an agent searches, Myco checks the first 20 results (10 when Clef is asked) and moves up the ones that answer the question. A search across every project matches words only and is not checked.
- **Spot a note that is already there**: when an agent saves a note, Myco says which of the closest notes already says the same thing. It never changes or removes a note.

Under each switch is what it did in the last 24 hours, and how it did when it was tested.

**What Myco decided** lists each decision for 14 days. **Show why** gives the results or notes it compared, how likely the model found each and, for a prompt, which it was given. Call a decision **Right** or **Wrong**; for a search you called wrong, choose which result should have been first. Choosing the same answer again takes it back. The decisions you answer are kept as tests until then. They stay on your server, and an answer never changes a note or a search by itself.

**What your answers show** says how often you called each model's decisions right, once you have answered 20.

**Decision models** lists the models in the order Myco asks them. If the first can't answer, the next takes over, and Health says so. **Move first** changes the order. **Try it on your answers** asks a model the decisions you answered and compares it with the model that made them, so you can see the difference before you switch. Each question it asks costs what that model costs. A Cloudflare server can use Clef on its own Workers AI; Jev needs a TypeSafe key. A local server with no key has no decision model, and searches and saves work without one. The list also says what text leaves the server and to whom, the measured thresholds and the cost.

### Connections

**Every login and key** lists each login an agent uses, with what uses it, who pays, when it last worked and **Replace**, which is the same tested step as on **Agents**; then each key for quick jobs, search and decision models. **What else is connected** lists **GitHub** (whether this server's App works, **Test**, and a link to **Repositories**, where it is set up) and each telemetry key. **Add a connection** first asks what kind (a model key, a launcher that reports activity, or an agent that reads one project from outside) and then shows only that kind's fields. A login for an agent is added on **Agents**. A telemetry key's row shows its expiry date, how to rotate a live key and how a launcher uses it. Rotation and expiry stop intake and preserve reports for 30 days from receipt. The row shows when the key ended until its data ages out. Confirming **Remove** deletes the reports and the key. See [Telemetry from a launcher](agents.md#telemetry-from-a-launcher-opentelemetry).

### Storage

How full this server's database is: its size now, how much it grows a day, and about when it would reach its limit from that size at that rate. Thirty days before that date, Health's **What needs you** says so.

On a Cloudflare server the limit comes from your plan, which Cloudflare does not tell Myco: choose **Workers Free** or **Workers Paid** under **Which Cloudflare plan are you on?** A database larger than the free plan allows is on the paid plan, so Myco uses that limit. Until the size or your choice settles it, the limit shows as unknown. On your own server the limit is what the disk allows with the space free on it now.

**What holds the space** is told by kind of record and by project. Those figures are estimates: once a day Myco reads up to 500 rows of each table and works out the rest, and the page says when it last did. If an estimate adds up to more than the database held, the page says it is not reliable and gives no shares. A new server shows growth after a week. Nothing on this page deletes or moves anything.

### Advanced

Seven folded groups, each with one line on what it holds and whether anything in it was changed, by whom and when. A link to a group, or to a setting inside one, opens it.

- **Pace**: **Size of each job** (small, medium or large, which decides the model it runs on) and **Overrides for each task**, which can choose a different agent, size, model, effort or schedule for one task (a model named there needs an agent beside it); how long projects count as active, when a quiet session is ready for a title, how often release tracking checks what shipped; **Tasks at once**, **Runs of one task at once** (2 across all projects by default) and **Runs of one task per hour**, where further runs queue; and the code map's **Update every** and **Paths left out**. Automatic code map updates need **Work without being asked** on, a connected repository and a ready runner.
- **What sessions are given**: **Session-start instructions** (one shared template, up to 4 KB; Myco's standard text until you write your own), injection at session or subagent start, spores and plans with prompts, and the planning reminder. **Items per prompt** shares its count between spores and plans; a 300-token budget can serve fewer.
- **New repositories and past sessions**: **Create a project for it** (whether a repository inside a machine's capture folders gets a project when none holds its remote; off, it waits for an administrator), **Importing past sessions** (turning it off also refuses manual import) and **Title imported sessions**.
- **How long things are kept**: **Keep captured event text in the database for** (30 days by default; the text of older events moves into verified archive storage; raw transcripts are always kept in file storage) and how long task records are kept. Sessions, prompts, replies, tool calls, plans and spores stay indefinitely.
- **Backups**: how to back up this server (`myco server backup`), then automatic recovery and how it is doing, then the interval and retained recovery copies. A local server writes verified recovery copies while it keeps serving; on a Cloudflare server a scheduled backup pauses the dashboard while it runs, so automatic backups start off there. For operator commands, see [Run your own Myco](self-hosting.md).
- **Upkeep**: search upkeep over the last day and the sources search by meaning passes over, housekeeping with **Run housekeeping now**, and the store checks with **Run now** and what each last found, then **Store check schedule** (automatic optimization and integrity checks). A check that found a problem also appears in Health's **What needs you**.
- **Owner actions**: transferring ownership of the server, and, for the owner, claiming raw data with no recorded uploader.

Access keys for external agents are in each project's settings; see [External agents](external-agents.md).

First extraction of a large history ramps at two automatic runs a day until the initial history drains or the active window expires. The normal automatic ceiling is 12 learning runs per project per day, with three slots reserved for recent live sessions. [How Myco learns](how-myco-learns.md) explains the four kinds of work.

## What Myco does in each project

An administrator changes these in **Project settings › What Myco does here**. All three switches are **on by default**; an explicit opt-out stays off.

| Switch | What it enables |
|---|---|
| Context for sessions | Session-start instructions and relevant spores and plans with prompts, subject to the server's injection settings. |
| Code map | A map of where things live in the project's code. |
| Learning | Learning spores from sessions, curating existing spores and learning from code. |

Map work and learning from code need **Project settings › Repository** connected. Agent work needs a registered runner. Scheduled work needs its separate server switches. Archived projects are excluded from automatic work.

## Starting work by hand

Every member can use **Myco’s work › Run a task**. By default a member who is not an administrator can start each task four times in a rolling day, across all projects. Administrators have no member daily limit.

To change that allowance for one task, set `memberRunsPerDay` in **Settings › Advanced › Pace › Overrides for each task**. For example:

```json
{"extract-curate": {"schedule": {"memberRunsPerDay": 10}}}
```

This gives each member ten manual learning starts a day. It is separate from the automatic schedule's daily ceiling. Concurrency limits queue work; reaching a member daily ceiling refuses another start until the allowance returns.

## What you set per machine

Open **Settings › People and machines**, choose **Manage** on the machine, and choose **Change folders**:

- **Folders it captures** names parent folders whose Git repositories join automatically. The machine's first sign-in asks for them. Anywhere else, or while the list is empty, a repository joins only when a project you are in holds its remote; any other with a Git remote waits in **Needs you** until it is connected.
- **Extra plan folders** adds plan locations beside each agent's own plan folder. Entries may be relative to a project, start with `~/`, or be absolute.

Only the member who owns a machine can change its settings. A change is picked up at that machine's next session start. To connect a repository that does not join by itself, run `myco member join` from it.

To inspect effective settings from a connected repository:

```bash
myco config get
```

It shows machine and member settings, and the server's settings when an administrator runs it. On a machine with no sign-in, such as one that only runs jobs, it shows the machine's release channel and whether it updates automatically. `myco config set update.channel <stable|beta|alpha>` changes [the release channel this machine follows](updates.md#choose-a-release-channel); use the dashboard to change any other setting. Personal settings such as a log level may be shown without being consumed by the 2.0 runtime.

## Sandboxes and CI

Generated hooks do not sign a sandbox or CI job in.

One piece already works: generate an agent's settings with Myco's hooks, without signing in, for a job to write into its sandbox:

```bash
myco settings --harness claude-code --project <project-id>
```
