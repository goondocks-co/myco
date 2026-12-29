# Who sees what

Before connecting a repository, check which project will receive the work and who belongs to it. Myco can record prompts, replies, tool activity and plans. Earlier sessions may be imported when you join.

## People

Members can read processed sessions and knowledge in their projects. Administrators can see every project. **Raw capture is private to its uploader.** Other project members can still read sensitive details in processed text.

Ask an administrator to check **Project settings › People**. If teams need separate administrators, use separate servers. [Review project membership](dashboard.md#people-and-machines).

You can leave a project yourself under **Settings › People and machines › Your projects**, and an administrator can take anyone out of one. Either way you stop seeing it at once and your machines stop sending to it. What you sent stays in the project, so [delete the sessions that are only yours](dashboard.md#health) before you leave if you don't want them there. An administrator who leaves or is taken out still sees the project, and their machines can still send to it. Sandboxes signed in to that project stop all the same, and their telemetry keys stop counting there.

## Coding agents and automation

A connected coding agent can search project knowledge and record findings. Automatic context varies by [agent](agents.md#what-agents-receive).

An [external agent](external-agents.md) with a project key can read that project’s knowledge and processed sessions. Clients with write tools can also record findings. Grant repository access separately.

## Model providers

Myco can send project text to the models that generate titles, summarize sessions, create search embeddings or run background tasks. Review the [model settings](configuration.md#titles-and-search) and [runner connections](configuration.md#connections) before you share sensitive work.

## Sensitive information

Myco masks patterns it recognizes. Plain passwords or text in images can still reach the project. [Respond to a leaked secret](secret-in-myco.md) if you find one.
