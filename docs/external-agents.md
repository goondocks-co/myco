# External agents

A maintenance bot opens a pull request overnight. A cloud reviewer can search
Myco for the incident that explains a line of code and flag the risk of removing
it. Each needs a client that supports remote HTTP MCP and access to your Myco
server. A cloud agent needs a reachable address, such as a [Cloudflare
Deployment](self-hosting.md#on-cloudflare). A local server on `127.0.0.1`
accepts connections only from its own machine. Repository permissions are separate.

Review [what the project contains](access.md) before granting access. Connecting
over MCP alone does not capture the agent’s sessions.

An **access key** gives one such agent read access to one project, plus the
ability to record what it found. Its writes are attributed to the key itself —
never to a person — so you can always see which findings came from the reviewer
and retire them as a group.

## What an external agent can do

| It can | It cannot |
|---|---|
| Search the project and read sessions, plans, skills and spores | Reach any other project, whatever it asks for |
| Record a new spore | Write or delete a plan |
| Mark one of its own spores replaced by another | Replace, retire or merge anyone else's knowledge |
| | See who wrote anything it reads |

The key reads and writes one project. Naming a different one is answered as
though the tool does not exist, so a misconfigured agent learns nothing about
what else you have.

## Issue a key

In the dashboard, open the project and choose **Project settings › Access keys ›
Add access key**. Give it a label you will recognise later, such as the name of the
service that will hold it.

**The key is shown once.** Save just the key in your agent’s secret store.
Leave out `Bearer` and `Authorization:`. If you lose the key, rotate it.
Myco keeps only a fingerprint and cannot show it again.

Every key expires. A year is the default; you can choose anything from one day to
a year, both when you add a key and when you replace one. Replacing a key ends
the old one the same instant.

<a id="connect-github-copilot-code-review"></a>

## Connect a remote MCP client

Use the `/mcp` URL from the key dialog. In the client configuration, type
`Bearer` followed by one space and the reference to your secret. The example
uses `$MYCO_KEY`. Follow your client’s rules for secret names, required
prefixes and how to reference a secret.

```json
{
  "mcpServers": {
    "myco": {
      "type": "http",
      "url": "https://your-deployment.example.com/mcp",
      "headers": { "Authorization": "Bearer $MYCO_KEY" },
      "tools": ["*"]
    }
  }
}
```

The resulting HTTP header should read `Authorization: Bearer <key>`.
A bare key in the header is refused.

Ask the agent to search the project. In **Project settings › Access keys**,
check when the key was **last used**. If it still says **never used**, check
the server URL, the secret reference and the space after `Bearer`.

Some reviewers call only read-only tools. They can use every tool available
to an access key except `myco_spores_write`, which records findings.

## Help the agent use Myco

Myco tells a connected agent when to search and sends it the Myco skill, a
short guide to using the tools well. A client that supports skills over MCP
finds the skill by itself. Any other client can read it with
`myco_skills {"op":"get","id":"myco"}`; Myco says so when the agent connects.

An agent still decides for itself whether to call a tool. If yours rarely
searches Myco, add this to the instructions it already reads:

```markdown
This project's memory is in Myco: past decisions, gotchas and earlier fixes.
Before you review or change code, call `myco_search` with a plain question
about that part of the project. Open a useful result in full by its id, and
name it when you rely on it.
```

### Notes for each agent

The setup above is the same everywhere. These are the differences, taken from
each vendor's documentation on 25 December 2026.

| Agent | Where to connect it | Where its instructions go | Good to know |
|---|---|---|---|
| [GitHub Copilot](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/extend-coding-agent-with-mcp) code review and cloud agent | Repository **Settings › Copilot › MCP servers** | `.github/copilot-instructions.md` | The secret's name must start with `COPILOT_MCP_`. Copilot uses tools only, so it does not find the skill by itself. Code review calls only read-only tools. |
| [CodeRabbit](https://docs.coderabbit.ai/integrations/mcp-servers) | **Connections** in the CodeRabbit app, with the key as an API token | The connection’s **Usage guidance** | On public repositories it uses MCP only when `knowledge_base.mcp.usage` is `enabled`. |
| [Claude GitHub Action](https://code.claude.com/docs/en/github-actions) | An MCP configuration file, passed with `--mcp-config` in `claude_args` | `CLAUDE.md` | Allow the tools with `--allowedTools`. Anthropic’s managed Code Review does not document MCP servers. |
| [Grok Build cloud agents](https://docs.grok.com/build/agents-window/cloud-agent/capabilities) (formerly Cursor) | The MCP menu in the web app, or the team dashboard | Not documented for cloud agents | Put the key in the connection’s `headers`. |
| [Bugbot](https://docs.grok.com/build/agents-window/bugbot) | **Automations**, from the servers your team has added | `.cursor/BUGBOT.md` | MCP needs a Team or Enterprise plan. |
| [Codex](https://learn.chatgpt.com/docs/third-party/github) code review | Not documented | `AGENTS.md`, under `## Code Review Rules` | The documentation does not say that cloud tasks or reviews can use a remote MCP server. |

## Use the plugin

Install Myco from your agent's plugin marketplace. The plugin connects to the
same `/mcp` endpoint with the same project access
key. Give it your Deployment URL and the key when your client asks. It carries
tools and shipped skills, but no binary or hooks, so plugin-only sessions are
not captured. Install the binary and [join your machine](quickstart.md) to add
capture. See the [plugin README](../plugins/myco/README.md) for configuration.

## Citing what produced a finding

An external agent has no Myco session to attach a finding to, so it cites the
work instead: the pull request it reviewed, or the commit it read. Ask it to pass
`provenance_kind` and `provenance_ref` when it records a spore — `"pr"` with the
pull request URL, or `"commit"` with the commit sha. Both are given together, or
neither.

That citation is what lets you trace a finding back to the change that prompted
it, months later, when the finding is all that survives.

## When something stops working

An agent whose key has expired, or whose key you rotated or revoked, is refused
outright. So is one whose key was made by an administrator who can no longer see
the project: they were removed from the server, or made a member and are not in
it. Check its status in **Project settings › Access keys**.
Issue a new key and update the other service's secret.

Nothing an expired key wrote is lost. The spores it recorded keep their
attribution, and the key's record stays so that attribution still points
somewhere.
