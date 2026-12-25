# <img src="docs/assets/favicon-sage.svg" width="44" height="44" align="center" alt=""> Myco

**Build in parallel. Keep the why.**

People direct coding agents, bots open pull requests overnight, and cloud agents review them. No one sees every decision. Myco turns scattered reasoning into tribal knowledge they can share.

A bot proposes removing a webhook check. A [cloud reviewer](https://myco.sh/external-agents) can search Myco over MCP and find the incident that explains it. A retry once charged a customer twice. You can verify the decision in the dashboard by opening the original session.

Enable background learning and Myco’s agents curate notes on a registered runner. Keyword and vector search help people and agents find them. With [decision ranking](https://myco.sh/how-myco-learns#system1) enabled, a fast System 1 model moves the results that answer your question to the top.

## Install

Fresh installs use Myco 2.x, including prereleases. Already on 1.4? [Read the migration guide](https://myco.sh/upgrade#upgrading-from-myco-14) first.

**macOS and Linux**

```sh
curl -fsSL https://myco.sh/install.sh | sh
```

**Windows** (PowerShell, x64 or ARM64)

```powershell
Invoke-RestMethod https://myco.sh/install.ps1 | Invoke-Expression
```

Joining a server works without Node.js. Cloudflare setup requires it. [Linux and Windows support](https://myco.sh/architecture/platform-packages) is in beta.

## Connect a project

Setup updates global settings for Claude Code, Codex, Cursor and [other supported agents](https://myco.sh/agents). Joining can import earlier sessions, so check [who can read them](https://myco.sh/access) first.

| Your starting point | What to run in your Git repository |
| --- | --- |
| [Joining a team](https://myco.sh/quickstart) | Run your administrator’s one-time login command, then `myco member join`. Ask your administrator for a GitHub connection link to access the dashboard. |
| You already use the dashboard | Run `myco setup --join <address>`, replacing `<address>` with your dashboard URL. |
| [Your own server](https://myco.sh/self-hosting) | Run `myco setup` and select **Start a new Myco**. Host locally on macOS, Linux or Windows x64. For shared access or Windows ARM64, choose Cloudflare. |

Start a new agent session in the repository and ask a question. Open **Today** in the dashboard and select your project to see the session. If the session is missing, run `myco doctor`.

**Automatic learning is optional.** An administrator can [register a runner](https://myco.sh/runners), connect an agent login and enable **Work without being asked** in **Settings → Agents**.

## Build from source

On macOS or Linux, you’ll need Git, Make, Node.js 20+ with npm, [Bun](https://bun.sh/) at the [pinned version](.bun-version), curl, unzip and a C compiler.

```sh
git clone https://github.com/goondocks-co/myco.git
cd myco
make source-build
```

This installs dependencies, builds the dashboard and verifies the native binary in `packages/myco-<platform>-<arch>/bin/myco`. It leaves your installed Myco untouched.

For a build that also runs lint and tests, use `make build`. See [Contributing](CONTRIBUTING.md) for focused tests, Windows builds and pull requests.

[Documentation](https://myco.sh/start) · [How Myco learns](https://myco.sh/how-myco-learns) · [Apache 2.0](LICENSE)
