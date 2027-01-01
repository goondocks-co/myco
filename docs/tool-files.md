# Show another tool in Myco

Myco can show what a session did with other tools, in words and not as raw calls: "Started a worker", "Sent a message". A tool tells Myco how by one JSON file. The file is data only; nothing in it runs.

Myco comes with files for [Hypha](https://github.com/goondocks-co/hypha), [routr](https://github.com/sirkirby/routr) and itself.

## A small file

```json
{
  "format": 1,
  "id": "desk",
  "name": "Desk",
  "recognise": { "servers": ["desk"], "commands": ["desk"] },
  "show": {
    "actions": {
      "create_note": "Wrote a note",
      "close": "Closed the desk"
    }
  }
}
```

With it, a call of the tool `create_note` on the MCP server `desk` reads "Wrote a note", and the command `desk close` reads "Closed the desk". Each turn and the session show how often Desk was used, and the count opens the turns that used it.

Check your file before you share it:

```bash
myco tool check desk.json
```

It names every fault and where it is. A field Myco does not know is a fault too, so a misspelled name is not ignored.

## Fields

| Field | What it says |
|---|---|
| `format` | `1`. |
| `id` | The name Myco stores. Lower-case letters, digits and `-`. Never change it. |
| `name` | The name people read, at most 40 characters. |
| `recognise` | Which calls are this tool's. It needs `servers`, `commands` or both. |
| `show.actions` | What each use is called, in words of at most 60 characters. |

### `recognise`

| Field | What it says |
|---|---|
| `servers` | The names of its MCP servers, as people add them to their agent. |
| `commands` | The programs a command line starts it with. |
| `operationField` | For a server whose tools each do several things: the argument that says which, such as `op`. |
| `toolPrefix` | How all its server's tools begin, such as `desk_`. Some agents record a call without its server's name; with a prefix Myco still knows it. |
| `toolCommand` | For a program that can call a tool of its server: `words`, what such a command starts with; `input`, the option with the arguments; `valued`, every option that is followed by a value. |

### `actions`

The left side is one of these:

- a tool of the server: `create_note`
- a tool and its operation: `notes:create`, where `operationField` names the argument
- the first words of a command: `close`, or `server update`. The longest match counts.

Uses without words of their own count as "Other". Of a command that has none, Myco stores only that it was "Other", never its text.

Two entries may have the same words; they are counted together.

## What Myco does by itself

- It knows how each agent spells a call, so the file has the plain names only.
- It reads a command line as a shell does: several commands, pipes, `$( … )` and `bash -c`. A name in quoted text, a comment or a document counts as nothing.
- When a command line that did several things fails, the failure is not put on one of them.
- It counts what is recorded from then on. Sessions recorded before show the tool once they are read again.

## Limits

A file has at most 64 KB and 200 actions. A server, a program or a prefix that another tool has is refused.

## Add your tool

Open a pull request on [Myco's repository](https://github.com/goondocks-co/myco) that adds the file to `packages/myco-shared/src/activity/declarations/` and names it in `index.ts` there. A server can't take a file of its own yet.
