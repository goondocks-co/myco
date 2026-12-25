# External agents

A maintenance bot opens a pull request overnight. A cloud reviewer can search
Myco for the incident that explains a line of code and flag the risk of removing
it. Each needs a client that supports remote HTTP MCP and access to your Myco
server. Repository permissions are separate.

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
| Mark one of its spores replaced by another | Retire or merge anyone else's knowledge |
| | See who wrote anything it reads |

The key reads and writes one project. Naming a different one is answered as
though the tool does not exist, so a misconfigured agent learns nothing about
what else you have.

## Issue a key

In the dashboard, open the project and choose **Project settings › Access keys ›
Add access key**. Give it a label you will recognise later, such as the name of the
service that will hold it.

**The key is shown once.** Copy it straight into the other service's secret
store. Myco keeps only a fingerprint and cannot show it to you again — if you
lose it, rotate the key rather than hunting for it.

Every key expires. A year is the default; you can choose anything from one day to
a year, both when you add a key and when you replace one. Replacing a key ends
the old one the same instant.

## Connect a remote MCP client

Use the `/mcp` address shown in the key dialog. For a client that asks for an HTTP
header, send the following line with your project key in place of `<key>`.

```http
Authorization: Bearer <key>
```

The header name is `Authorization`. Its value is `Bearer <key>`, including one
space after `Bearer`. Myco shows the complete value when you create the key.
A bare key in this header is refused.

## Connect GitHub Copilot code review

In your GitHub repository settings, create an **Agents secret** with these fields.

| Field | What to enter |
|---|---|
| Name | `COPILOT_MCP_MYCO_AUTH` |
| Value | `Bearer <key>` (paste the complete value from Myco) |

Copilot sends the secret as the entire header value. Leave `Authorization:`
out of the secret and include `Bearer` only once, in the secret itself.

Add the following remote HTTP server in your repository’s MCP settings.
Replace the example URL with your Myco address and keep the secret reference
as shown.

```json
{
  "mcpServers": {
    "myco": {
      "type": "http",
      "url": "https://your-deployment.example.com/mcp",
      "headers": { "Authorization": "$COPILOT_MCP_MYCO_AUTH" },
      "tools": ["*"]
    }
  }
}
```

To see that it works, request a review from Copilot, then look at the key in
**Project settings › Access keys**. A key that still says "never used" has not
got in; most often the secret is missing the word `Bearer`.

Copilot code review calls only tools that never write. It gets all of them except
`myco_spores_write`, which saves a spore; the Copilot cloud agent gets that too.

Copilot reads `AGENTS.md` from the head branch of the pull request it is
reviewing, so the instructions telling it to use Myco belong in that file, on the
branch. The line in this repository's own `AGENTS.md` is the working example.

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
outright. Check its status in **Project settings › Access keys**.
Issue a new key and update the other service's secret.

Nothing an expired key wrote is lost. The spores it recorded keep their
attribution, and the key's record stays so that attribution still points
somewhere.
