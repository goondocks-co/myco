# The dashboard

The dashboard is where your team sees what its agents did and what Myco learned from it. It runs on your server. Open it from a connected repository with:

```bash
myco open
```

You sign in with GitHub. Your GitHub account reaches the dashboard through your sign-in as a member. An administrator connects it from **Settings › People and machines**: they choose **Connect GitHub** on your row and send you the link it makes. Open that link while signed in to GitHub as yourself. For a brand-new server, the owner starts with `myco setup`; see [Run your own Myco](self-hosting.md) for guided creation and the manual owner commands.

## Get started

On **Today**, **Get started** shows the next action for your setup, with links or commands to continue. It checks what has actually happened; an imported session does not count as live capture. Administrators see server and runner progress as well as capture; members see their own machine and session steps.

The checklist also appears when **Projects** is empty. **Hide for a week** dismisses it in this browser for that long; **Show Get started** brings it back on the empty Projects page while steps remain. Once every step is done, Myco records that and Get started does not come back, even if a step later stops holding (a runner goes offline, for example): for administrators, once for the whole server; for each member, once for their own steps. A recovery into a new server starts its server steps again. Needs that can return are raised under **Needs you** instead. If it cannot check progress, it says so and offers **Retry**.

## Your projects

Today, Sessions, Knowledge and Myco's work each show one project, or every project you are in at once. An administrator is shown every project on the server. Switch with the project picker. Administrators can also open **Projects** for the full list and session counts.

### Today

**Today** shows what happened today: the sessions your agents captured, and what Myco made of them, in a timeline. Earlier days are a click away.

Beside the timeline, **Capture** shows which agents have sent sessions lately, and from which machines. **Needs you** lists what is waiting for you: a problem on one of your own machines and, for an administrator, anything on the server. When someone works in a repository of a project they are not in, it names the person and the project, and offers **Add to project** and **Dismiss**; their machine keeps that work for up to 7 days, and only up to a limit. Repositories Myco does not capture yet are listed there. A folder with no Git remote is not: it waits on its machine's page, under **Settings › People and machines**, where you connect it, dismiss them all together or leave out the folder above them.

### Sessions

**Sessions** lists every captured session, newest first, with its title and summary. Search it by title, first prompt, agent or branch, or narrow it to one agent or one person. On a server with more than one person, each row says whose session it is.

A session's page has the conversation turn by turn, with the tool calls inside each turn. It ends with **what came of it**: the spores Myco learned from the session, and each run of Myco's work that read it, with how it ended or how far it is. Its **Outcomes** tab lists the commits the session started and ended on, and each pull request, issue, tag, release or deploy its agent reported creating, linked when it is on GitHub. Its **Family** tab shows, on one timeline, the session that started it or that it continues, the sessions that followed it, and the sub-agents that ran inside it, all from what each session's own start recorded; launchers' reports are listed below it as reports.

### Knowledge

To verify a decision, search for a term such as “webhook” and open its note. Under **Where it came from**, choose **Open the session** when a source session is available. Check what failed, who proposed the fix and whether the assumptions still hold.

**Knowledge** is what the project knows, in four parts:

- **Spores.** The decisions, gotchas, discoveries, trade-offs and fixes Myco has learned, newest first. Narrow them by kind or by project. Each spore has its own page, with where it came from and what it replaced.
- **Plans.** The plans your agents wrote, on a board by status: in progress, open, done and abandoned. Each plan links to the session that wrote it.
- **Code map.** The project's map of where things live in its code. Select one project to read its map.
- **Search check.** Whether search finds the answers it should, for one project. You keep questions you know the answer to; Myco asks its own search each of them once a day and shows how many of the answers it finds, how many of those first, and whether that is better or worse than a week before. The questions search misses come first. Where **Put the best search result first** is on, these questions and the results they find go to the decision model, like any search.

To add a question to the search check, choose **Add a question**, type it as you would ask it, and pick the right result. When the right one is not there, search for it with other words; the question stays as you typed it. A spore's page and a plan's page offer the same under **Add a question it should answer**. A project keeps up to 200 questions, and everyone in the project can read, add and remove them and choose **Check now**.

When a spore that answers a question is replaced, the question follows the replacement. When it is retired with nothing in its place, or a plan's section is gone, the question says that its answer is gone and offers picking another. While the project can't be searched by meaning, the check waits and says so.

### Myco's work

**Myco's work** opens on what Myco is doing now:

- **Running now:** each task running, the machine and model running it, how long it has run, and what it did last.
- **Waiting:** work that is queued or due, and why it waits. For example, no runner can sign in, the daily curation limit is spent, the next run needs a larger daily budget, or the code map is not due yet. What was spent against the server's daily budget, and what a run that doesn't fit it needs, are shown to administrators.
- **Needs you:** work that keeps failing, in Myco's own words, with a link to the run. An item goes away by itself once a later run succeeds.

Below that, Myco's work shows what Myco's own work came to: what it learned, the sessions it titled, the code map updates and what it learned from the code. Open any run to see what it read, what it produced, and who started it.

Open pages keep themselves up to date while they are in view, and update sooner while something is running. A page in a background tab stops checking until you come back to it. With many projects, Myco's work across every project checks the ones with something running, waiting or failing first and says when it did not check them all.

**Run a task** starts work now instead of waiting for the schedule:

- **Learn from sessions**
- **Update the code map**
- **Learn from the code**
- **Curate stale plans**

Every member can run a task in a project. A member who is not an administrator can start each task four times in a rolling day, across every project. Once that limit is reached the dashboard says so and starts nothing. An administrator has no daily limit. Work you start waits for a registered runner, like the rest of Myco's work. See [How Myco learns](how-myco-learns.md).

### Project settings

An administrator sets what Myco does in each project under **Project settings**:

- **People.** Who is in the project and how each was added, with **Remove** beside each, **Leave** beside yourself, **Add a person** for someone on this server, and **Invite someone new** for someone who is not. People outside a project can't see it, except administrators. An archived project takes nobody new until it is unarchived.
- **What Myco does here.** Its switches are **Learning**, **Code map** and **Context for sessions**. They are described in [Configuration](configuration.md).
- **Repository.** The repository Myco reads to build the code map and learn from the code.
- **Access keys.** Keys for agents that are not members, such as a hosted code reviewer. See [External agents](external-agents.md).
- **Release tracking.** Which refs count as merged and released.

## Your machines

**Settings › People and machines** lists your machines, for every member, and an administrator sees every machine there, including runners nobody signed in on. **Manage** opens a machine's own page. It leads with what the machine is doing (Working while a runner on it holds a run, Capturing, Online while a runner waits for work, Paused, Not ready, Quiet since a day, Offline or Removed), whose it is and since when, then answers:

- **Does it do Myco's work?** One card for each runner registered on the machine, each with its own controls: turn it on or off, for an administrator whether it uses the server’s list of agents or one of its own, its recent runs, and removing it as a runner. A machine runs as a runner when its registration was approved for it, whatever its later check-ins report. Otherwise, what makes it a runner: one command, or, on a machine that was removed as one, the commands that clear the old registration and register it again.
- **What does it capture?** The agents set up on it, the folders whose repositories it captures by themselves (**Change folders** holds **Folders it captures**, **Extra plan folders** and the rest of its folder settings), repositories waiting outside them with **Connect**, when it last captured, and **What it sent**.
- **How does it stay current?** Its update preferences, and for a runner the release it reported, with **Update … now**, or **Check … for an update now** when no newer release is known.
- **Stop it capturing** ends its sign-ins, so it sends nothing more; a runner on it keeps taking work until it is removed in its own card. What it sent is kept. The ⋯ menu beside its name renames it.

A machine is described only by what the server recorded. A runner reports its operating system, CPU type and version; a machine that only captures reports none of these, so its page leaves them out.

### Machine names

A machine is named for its host name when it signs in. You see your own work as **on** the machine's name, or **on your machine**. Other members see it as **from** you, never your machine. Administrators can inspect other members' machine names on **Settings › People and machines**. On Today, Sessions and Myco's work, even an administrator sees another member's work as **from** that member.

## For administrators

The server pages sit at the foot of the menu. Every member can open **Settings › People and machines**, which lists who is on this server by name beside their own projects and machines; roles, invitations, sign-ins, managing people and the other server pages are for administrators. The addresses `/people` and `/me/machines` lead there.

### Projects

**Projects** lists every project with its session count, when it last sent a session, and its archive state. Open a project to see its work, or use its project settings to change what Myco does there.

**Archive** stops capture and new work there, keeps everything readable and can be undone. **Remove**, in an archived project's menu, takes the project away for good. It works once the project is empty: every session deleted, no spore in use, and no run waiting or going. Until then the dialog lists what is left and where to see to it. Afterwards nobody can open the project, its access keys and code map are gone, and its repository is free for another one. Work a machine still holds for it is never sent; to capture that repository again, someone connects it with `myco member join`. Retired spores stay stored out of reach, so erase any that hold something private first.

### People and machines

**Settings › People and machines** lists the server's members, the invitations still open, and every machine. A person's **Manage** holds what you may do to them:

- **Invite a teammate** makes a one-time link for someone new. It is good for an hour or a day. Give their name with it, and that is what everyone here sees from the moment they join. Pick the projects they join, too: with none picked, they see none until you add them to one. Opened in a browser, the link shows your teammate those projects and what their computer will share, then the install command and the exact `myco login` command to run. That command asks them to accept before they join. The list here names an invitation's projects and drops it once it is used. **Project settings › People** has the same dialog under **Invite someone new**, with that project picked.
- **Rename** changes the name everyone here sees for a person. Only the owner can change the owner's.
- **Add a machine** makes the same kind of link for a member who is already here. Use it for a second machine of theirs, or one whose sign-in ended.
- **Connect GitHub** links a member's GitHub account so they can open the dashboard.
- **Remove** ends a member's access, and with it the access keys and telemetry keys they made. A service that used one needs a new key from another administrator. Their history stays, and their machines stay theirs. The server's owner can bring them back with **Re-admit** in the **Removed** list: they get back their role, projects and GitHub account, and sign in again in the browser and on each machine. Whatever sign-in, invitation, link or key ended with the removal stays ended.
- **Projects** lists the projects a person is in and how each began, with **Remove** on each and **Add to a project**.
- **Make member** takes administration away from an administrator. They keep the projects they are in and lose the others, and the access keys they made for those others stop working.

**Manage** also shows when a person accepted what this server's machines share, if they were asked.

**What this server's machines share** is the text a new person accepts, for everyone here to read. An administrator can add **This server's own terms** under it: text or a link, up to 2,000 characters. A change asks nobody who already joined again; an invitation still open shows the new terms.

**Review who is in which project** lists the people in no project and each person's projects. **Add to a project** puts a person in an active project. On a server that people worked on before projects had members, Myco placed each person in the projects their recorded work names, and the review also lists the records it couldn't match to anyone. An administrator dismisses it there once it is reviewed. **Needs you** says when someone is in no project.

**Remove**, there or beside a person in **Project settings › People**, takes them out of one project, an archived one too. They stop seeing it at once and their machines stop sending to it; what they had not sent stays on the machine, and what they sent stays in the project. An administrator can add them again. An administrator who leaves or is taken out still sees the project, and their machines can still send to it, because of their role. Sandboxes signed in to that project stop all the same, and their telemetry keys stop counting there. Taking someone out is not turned into a reminder to add them: **Needs you** says nothing about it for a week, even if they go on working in that repository.

Everyone finds **Your projects** on the same page, with **Leave** on each one. Leaving does the same as being removed. To delete sessions that are only yours, do that before you leave: afterwards only an administrator can.

### Runners

Open **Myco’s work › Runners** to see the machines explicitly registered to run Myco's work, their latest contact and the agents they offer. An administrator also sees what waits in the queue across the server; a member sees each runner, and its last runs in the projects they can see. Registering a runner is separate from signing a member machine in. **Add runner** gives registration instructions. An administrator approves the device link and can later stop access from this page. **Myco’s run sign-ins**, at the foot of the page of runs beside it, lists the sign-ins Myco's own runs used.

### Settings

**Settings** holds everything that applies to the whole server, in eight sections:

- Agents
- People and machines
- Repositories
- Titles and search
- Decisions
- Connections
- Storage
- Advanced

[Configuration](configuration.md) walks through each one.

### Health

**Health** answers two questions about the server itself:

- **Is the server well?** One answer, **Yes**, **Repairing**, **Needs attention** or **No**, with a sentence saying why, over five lines: **Sessions arriving** (when capture was last received, from whom and for which project; quiet after a day without any; and since when files can’t be stored, with what to check, while each machine keeps its sessions and sends them once storing works; Myco tries storing again once at least ten minutes have passed without a failure, so the line clears by itself), **Learning from them** (when learning last completed, what waits, and whether it is moving, held, failing or has waited 30 minutes with no machine taking it; unknown where learning is due and there are more projects than could be checked for that), **Somewhere to run** (runners that can do Myco's work now, of how many, and runs held for a reason you can change), **Within budget** (what counts against the daily budget now, and any task that needs a larger one, or Not applied) and **Database and storage** (answering, at the expected version, with its storage set up, and how full it is, unknown until its size and limit are, though a Cloudflare plan not chosen yet is only a note; it also reflects a store check that found a problem and a failed or overdue automatic backup). Each line takes the worst of its facts. **Repairing** means Myco is putting it right by itself, such as a failed run it will try again, and there is nothing for you to do. If it hasn’t worked after about a day, it moves to **Needs you** with what was tried and what you can do. What is only worth knowing, such as a session that may be missing some turns, is said on its line and lowers nothing. The answer is **No** when any line is No, **Needs attention** when any line needs attention, is unknown or could not be read, **Repairing** when nothing else is wrong, and **Yes** only when every line is Yes.
- **What needs you:** only what has a step for an administrator to take, with a way to finish it and, where Myco has one, a choice: have Myco repair it, **Leave it as it is**, or turn the work off for that project. Myco asks again about one you left only if it gets worse or happens again. **Decisions** lists who chose what and how a repair went, and takes a choice back with **Undo**. A problem on somebody’s own machine is theirs to answer, so it is only noted here. A store check that found a problem, a stored key that was rejected and a failed automatic backup appear here too.

**Download diagnostics** at the foot of Health writes one file describing the server, with no keys and no captured content, to attach to an issue.

Automatic backups are in **Settings › Advanced › Backups**; to back up a server yourself, run `myco server backup`. Each hosted backup pauses database requests during its database export; the dashboard and tools cannot read or save data, and member capture waits for later delivery. Larger databases take longer. Housekeeping, search upkeep and the store checks, each with a way to run it now, are in **Settings › Advanced › Upkeep**. Figures such as how often agents call Myco per prompt, each with the sample behind it, are on **Is Myco helping?**, linked from Knowledge for administrators.

You can delete a session that is only yours: every part of it came through your own sign-ins and machines, and nobody else changed a plan of it. Choose **Delete session** from the menu on its page. To delete several, narrow **Sessions** to yourself with the **Member** filter, select them and choose **Delete…**. An administrator can delete any session, on its page. The confirmation says what goes and what stays: the spores learned from a session stay with the team. A deletion can't be undone.

On a hosted Deployment, deleting a session removes it from Myco now, while its stored data is kept for at least 30 days before removal. The confirmation says so before deletion. Native session deletion keeps its existing storage lifetime. On either, backups made before keep the text: automatic recovery copies until they age out, copies you made until you delete them, and an export made with an earlier version until you [remove it](recovery.md#remove-an-export-made-with-an-earlier-version).

An administrator can erase a spore from its page. [If a secret got into Myco](secret-in-myco.md) covers both, in order, and what stays.
