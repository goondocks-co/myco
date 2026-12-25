# Myco

Your project's memory: the sessions that happened, the durable observations drawn from them, and the plans. Skills and tools for reading why the code is the way it is, and for recording what you learn.

## What this plugin carries

The plugin connects to one project's knowledge through your Myco server. It includes skills and an MCP connection with **no binary and no hooks**. Plugin-only sessions are not captured.

Ask your agent to find a past decision and explain why the team made it. For example, “Search Myco for payment retries. What did the event ID check prevent?”

For Grok Build, run `myco member provision grok-build` after connecting the binary. It registers tools in `config.toml` and capture in `hooks/myco.json` under `GROK_HOME` (by default, `~/.grok`).

To capture sessions and import history, [join your machine](https://myco.sh/quickstart) with the binary. The **myco-setup** skill walks you through it. Background learning requires a [registered runner](https://myco.sh/runners) with a working agent login.

## Configuring it

Your client asks for two values the first time it loads the plugin:

- **Deployment URL** — The base URL of your team's Myco deployment, for example https://myco.example.com
- **Access key** — A project access key from your deployment dashboard. It reaches one project and expires.

## What the access key costs

- It reaches one project. Working across several means one key, and one plugin configuration, per project.
- It expires. A key lasts a year unless whoever made it chose less. When it lapses the tools stop answering and a new key has to be pasted in.
- Only a deployment administrator can mint one. It comes from the deployment dashboard; the plugin cannot request its own.

For a bot or hosted code reviewer, see [project key setup](https://myco.sh/external-agents). Signing in with the binary gives your machine its own member credential.

## License

Apache-2.0. https://myco.sh
