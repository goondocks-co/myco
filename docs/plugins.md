# Plugins

A plugin extends Myco with another tool. Session pages then show what was done with it in words, such as "Started a worker" or "Sent a message", which sessions handed each other work, and who wrote the messages it brought in. A plugin is one manifest, a JSON file. It is data only; nothing in it runs.

## Add a plugin

Myco comes with no other tool's plugin. An administrator adds the ones you use:

1. Get the tool's manifest from its maker, or write one as shown below.
2. Open **Settings → Plugins** and choose **Add a plugin**.
3. Paste the manifest or choose its file. Myco checks it as you go and names every fault.
4. Choose **Add**.

It counts for every project on the server, from the next call on. Sessions recorded before stay as they are until they are read again. To change a plugin, open it there and choose **Edit**; changed words show in earlier sessions too. If you remove one, later calls appear under their own names, and sessions so far keep their words.

If you make a tool, keep its manifest in the tool's own repository, so the people who use it can add it.

This is not the plugin that [adds Myco to your agent](external-agents.md#use-the-plugin).

## A small manifest

```json
{
  "format": 1,
  "id": "desk",
  "name": "Desk",
  "recognise": { "servers": ["desk"], "commands": ["desk"] },
  "show": {
    "actions": {
      "create_note": "Wrote a note",
      "take_note": "Took a note",
      "close": "Closed the desk"
    }
  }
}
```

With it, a call of the tool `create_note` on the MCP server `desk` reads "Wrote a note", and the command `desk close` reads "Closed the desk". Each turn and the session show how often Desk was used, and the count opens the turns that used it.

Check your manifest before you share it:

```bash
myco plugin check desk.json
```

It names every fault and where it is. A field Myco does not know is a fault too, so a misspelled name is not ignored.

## Fields

`format`, `id`, `name` and `recognise` are required. `show`, `messages` and `lineage` may be left out.

| Field | What it says |
|---|---|
| `format` | `1`. |
| `id` | The name Myco stores. It begins with a letter; then lower-case letters, digits and `-`, at most 40. It can't be changed later. `all`, `failed`, `key`, `myco` and `you` are taken. |
| `name` | The name people read, at most 40 characters. |
| `recognise` | Which calls are the tool's. It needs `servers`, `commands` or both. |
| `show.actions` | What each use is called, in words of at most 60 characters. |
| `messages` | How your tool marks the messages it brings into a session. |
| `lineage.handedWork` | Which uses hand work from one session to another. |

### `recognise`

| Field | What it says |
|---|---|
| `servers` | The names of its MCP servers, as people add them to their agent. Without `__`, which agents write between a server and its tool. |
| `commands` | The programs a command line starts it with. |
| `operationField` | For a server whose tools each do several things: the argument that says which, such as `op`. |
| `toolPrefix` | How all its server's tools begin, such as `desk_`. Some agents record a call without its server's name; with a prefix Myco still knows it. A tool without the prefix is then not counted. |
| `toolCommand` | For a program that can call a tool of its server: `words`, what such a command starts with; `input`, the option with the arguments; `valued`, every option that is followed by a value. |

### `actions`

The left side is one of these:

- a tool of the server: `create_note`
- a tool and its operation: `notes:create`. It needs `operationField`.
- the first words of a command: `close`, or `server update`. The longest match counts.

Uses without words of their own count as "Other". Of a command that has none, Myco stores only that it was "Other", never its text.

Two entries may have the same words; they are counted together.

### `messages`

Some tools bring messages into a session, such as an answer a person gave in a chat app. Agents file what a tool's hook adds as a system notice. With `messages`, Myco shows each message as its sender's prompt: "From you, through Desk" for the person whose session it is, and under the sender's name for anyone else. Titles, summaries and learning read it as such a prompt too.

There is no common standard for this, so your tool keeps its own tags and the manifest says how to read them. If Desk writes this:

```text
<desk-asked note="812">
> Publish it now?
</desk-asked>
<desk-note note="812" by="owner">
> Yes, publish it
</desk-note>
```

its manifest says:

```json
"messages": {
  "tag": "desk-note",
  "person": { "attribute": "by", "is": "owner" },
  "sender": "name",
  "question": { "tag": "desk-asked", "key": "note" }
}
```

- `tag` is the tag around a message.
- `person` is the attribute and the value that only a message of the session's own person has. Write it only once your tool has verified them. Myco takes your tool's word for it.
- `sender` is the attribute that names anyone else. If it is the same attribute as in `person`, make sure nobody else can have that value as a name.
- `question` may be left out. It is the tag around what a message answers, and the attribute that has the same value on both. Without it, an answer such as "Yes" teaches nothing.

Myco asks two things of the text, so that a tag someone writes in a message is not taken for your tool's:

- Each tag stands alone on its line, and every line between them begins with `>`.
- In a value, `"`, `<`, `>` and `&` are written `&quot;`, `&lt;`, `&gt;` and `&amp;`.

Your tool can write its own words around the tags. Myco reads messages in what hooks add to Claude Code and Codex sessions, but not yet in what a Stop hook adds in Codex. Any hook on a machine can write these tags, so a hook that prints text from elsewhere should not pass them on.

### `lineage.handedWork`

When one session gives work to another through your tool, Myco can show each of them under "Worked with" in the other's Family tab. Your tool gives every piece of work one value, and both sessions have to come across it:

```json
"lineage": {
  "handedWork": {
    "gave": [{ "action": "create_note", "exchange": "answer.note.key", "title": "asked.text" }],
    "took": [{ "action": "take_note", "exchange": "answer.note.key" }, { "started": "desk.note" }]
  }
}
```

- Both `gave` and `took` are needed, with one to ten entries each. They name actions from `show.actions`. Only calls of a server's tools count, and only those that succeeded.
- `exchange` says where the call holds the value: `asked` for the arguments or `answer` for the answer, then up to eight field names. The answer is the JSON object your tool returns: its structured content, or else the first text that is a JSON object. Keep it short: for agents whose calls Myco learns from hooks, such as Grok Build and Antigravity, it has only the first 4,096 characters, and an answer cut short links nothing.
- `title` is optional and says where the work's name is, on a call in `gave` or `took`. Its first line is shown. Where both have one, the giver's counts.
- `started` is for a tool that starts a session with its work. Put the value in the session's [`BAGGAGE`](https://www.w3.org/TR/baggage/) under this name, percent-encoded. The name begins with the plugin's `id` and a dot. Your machines send Myco only the names your plugins declare. A machine learns a new one when one of its sessions gets context from Myco, or when it connects a folder, and then knows it in every folder. So the first session after you add the plugin may not be linked this way.

**The value** has to be unique everywhere: a UUID or 32 hexadecimal digits, alone or with `/` and a name behind it, such as `7f9c2ba4-e88f-4d2c-9a51-3f0f4b7c6d10/T-12`. Make a new one for each piece of work, because whoever knows a value can say they took it. A plain number links nothing. The name behind `/` has letters, digits, `.`, `_` and `-`, at most 128.

Myco links two sessions only when one gave and the other took the same value. A link is shown to people who may read both sessions.

To show which session started another, you need no plugin. See [Sessions that start other sessions](agents.md#sessions-that-start-other-sessions).

## What Myco does by itself

- It knows how each agent spells a call, so the manifest has the plain names only.
- It reads a command line as a shell does: several commands, pipes, `$( … )` and `bash -c`. A name in quoted text, a comment or a document counts as nothing.
- When a command line that did several things fails, the failure is not put on one of them.
- It counts what is recorded from then on. Sessions recorded before show the tool once they are read again.

## Limits

A manifest has at most 32 KB and 200 actions, and a server has at most 20 plugins. A server, a program or a prefix that another plugin has is refused.
