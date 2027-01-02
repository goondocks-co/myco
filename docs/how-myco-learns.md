# How Myco learns

One agent fixes a double charge. Weeks later, a reviewer asks why the webhook checks each event ID. Myco helps the reviewer find the decision and the session that explains it.

Your coding agent can save a decision as a note called a **spore**. With [scheduled learning](#when-it-runs) enabled, Myco’s agents use language models on a registered runner to review completed work and keep that knowledge current. You can [verify the result in Knowledge](dashboard.md#knowledge).

## What Myco produces

**Titles.** Myco gives sessions titles and summaries so you can find the work again.

**Learning.** Myco reads prompts it has not read yet and records decisions, gotchas, discoveries, trade-offs and fixes as spores. It also curates existing knowledge: a newer finding can replace an outdated spore, and several related spores can become one.

**Learning from the code.** Myco can read an established repository and its Git history to write the project's first spores. Start this when you want knowledge from work that predates session capture.

**Code map.** One map per project describes where things live and which files matter. Read it under **Knowledge › Code map**, or let an agent ask for it through Myco's tools.

**Plans and turns.** Capture sends plan files to **Knowledge › Plans** with their source sessions. Myco can review plans later and summarize individual turns into searchable cards.

## Finding the right decision

Keyword search finds exact terms. With an embedding provider, Myco also searches a vector index for related ideas and combines the rankings. This helps a search for “charged twice” find a note about payment retries. Cloudflare uses Vectorize and defaults to Workers AI for embeddings. A local server starts with keyword search and uses SQLite with sqlite-vec when you enable embeddings.

<a id="system1"></a>

### Ranking with decision models

Two notes mention webhooks. One lists payment regions. The other explains how retrying a successful payment can cause a second charge. Which one helps a reviewer decide whether to remove the event ID check?

Keyword and vector search find both. With decision ranking enabled, Myco asks a System 1 decision model, a small and fast one, which of the top results answer the question, 20 with Jev and 10 with Clef, and moves those up. In our test of 113 questions with known answers, the right note came first 62 times with Jev by TypeSafe, against 49 without a decision model. With Clef on Workers AI it came first 56 times.

The same models tell an agent that saves a note when one already there says the same thing. Myco never changes or removes a note because of it.

Jev also chooses which notes a prompt gets. In our test of 60 prompts, 67% of the notes it chose were directly useful, against 13% of those picked by closeness alone. Clef did not do well enough at this and is not asked.

**With a TypeSafe key stored,** all three start on and Jev is asked first. **Without one,** all start off; on Cloudflare you can turn on the first two and Clef answers, and a self-hosted server needs the key. You can turn any of them off, or choose which model is asked first. The model that answers is sent the search, note or prompt and what it is compared with, with recognized secrets masked first: Jev runs at TypeSafe, Clef in your own Cloudflare account.

Searches across every project match words only and are not ranked this way. Automatic context at the start of a session has separate controls. [Settings › Decisions](configuration.md#decisions) has the switches, and shows what Myco decided and why.

## Where the work runs

Every Myco task runs on a **registered runner**, using an agent already signed in on that machine: Claude Code, Codex or OpenCode. The server holds the queue, builds the task's prompt and checks the result. The runner takes the work and drives the agent.

Signing a machine in for capture does not register a runner. Running a server does not start one either. An administrator must explicitly register a runner and approve it in the dashboard; see [Runners](runners.md). **Runners** shows registrations, contact and available agents.

Work waits when no runner can take it. If a repository task is waiting, its runner also needs to be able to check out the connected repository. **Myco’s work** shows why a run is waiting.

## When it runs

| Work | When |
|---|---|
| Titles | After a session's first turn, or ten minutes into a long one. The title is brought up to date when the session ends or goes quiet, and every four hours while it runs. A runner must be available. |
| Learning | After a session ends or has been quiet for a while, and about every eight hours while one keeps working. **Work without being asked** must be on. |
| Learning from the code | When someone starts it. |
| Code map | When someone starts it, or on its schedule when the project’s **Code map** switch and **Work without being asked** are on; the default interval is six hours. |

The three project switches **Context for sessions**, **Code map** and **Learning** are on by default. Learning from sessions and code needs **Learning**; maps need **Code map**. Map work and learning from code also need a connected **Repository** in **Project settings**.

Automatic learning needs **Settings › Agents › Work without being asked**, which starts off. Projects with **Code map** on keep their map current under that schedule after new capture, including during active work. They need a connected repository and a ready runner, and task limits apply. Capturing sessions does not depend on scheduled work. Imported session titling has its own **Title imported sessions** control.

Learning from a large initial history starts gradually: at most two automatic extraction runs a day until that initial history drains or the active window expires (14 days by default). Once that ramp ends, the default ceiling is 12 automatic learning runs a day per project, with three of those slots reserved for recent live sessions. The schedule also skips projects without eligible new material. These limits can be changed through task overrides.

Across projects, **Runs of one task at once** defaults to 2. Further work waits in the queue. See [Configuration](configuration.md) for limits, schedules and agent choices.

## Starting work yourself

Under **Myco’s work**, **Run a task** offers:

- **Learn from sessions**
- **Update the code map**
- **Learn from the code**
- **Curate stale plans**

**Learn from sessions** takes the newest session of the last 7 days that has something left to learn from, once it has ended, been quiet for a while or kept working for about eight hours. If its turns have no summaries yet, Myco writes them first, even while **Work without being asked** is off.

Any member can start these tasks without enabling the schedule. The project switch, repository requirements and runner still apply. By default a member who is not an administrator can start each task four times in a rolling day, across all projects. Administrators have no member daily limit. The dashboard says when that limit is reached.

## What agents get back

[Agent support varies](agents.md#what-agents-receive). **At session start**, a supported agent can receive the project id and the server's session-start instructions, when **Context for sessions** and the corresponding injection setting are on. Myco ships a standard text that tells the agent what Myco is and when to search and save; an administrator can replace it under **Settings › Advanced › What sessions are given**. It is shared across the server's projects.

**During a turn**, relevant spores and plans can be served within a small shared budget. Where Jev is set up it chooses at most two, often none. Without it, and in a session that another session started, closeness to the prompt chooses. Myco tracks what that session has already received. A planning prompt can also receive a reminder to save the plan. The controls are under **Settings › Advanced › What sessions are given**.

**Through MCP**, an agent can search project knowledge, read sessions, plans and spores, save findings and plans, and ask for the code map. See [Agent tools](agent-tools.md).
