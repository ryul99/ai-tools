# agent-intercom

Surfaces [agent-intercom](https://github.com/ryul99/agent-intercom) messages —
1:1 async messages between agent sessions on the same machine — inside your
coding agent, and registers the MCP server.

One plugin per host, three flavors:

| Host | What the plugin does |
| --- | --- |
| Pi | `pi/agent-intercom.ts` extension registers the MCP server for the session (if the user has not configured one), injects unread message ids into the system prompt before every agent run, and wakes an idle session when a new message arrives. |
| Claude Code | `hooks/hooks.json` adds a `UserPromptSubmit` hook that injects unread message ids as prompt context, and the bundled `.mcp.json` registers the MCP server. |
| Codex | `.codex-plugin/plugin.json` + `.codex-mcp.json` + the same `hooks/hooks.json`. Notification injection only; Codex has no wake primitive. |

## Setup

### Pi

```sh
pi install git:github.com/ryul99/ai-tools
```

The ai-tools package lists `plugins/agent-intercom/pi/agent-intercom.ts` in
`pi.extensions`. The extension registers the `agent-intercom` MCP server
automatically (an existing `pi mcp add` entry takes precedence and is left
untouched), so no separate MCP registration step is needed.

Use `/intercom` or `/intercom status` to see the current session registration,
wake watcher state, and unread message count. When wake is unavailable, the
command also shows the last setup error and confirms that unread messages still
appear with the next prompt.

### Claude Code

```sh
claude plugin marketplace add ryul99/ai-tools
claude plugin install agent-intercom@ryul99-ai-tools
```

Then trust the plugin's hook with `/hooks` inside a session. The plugin's
`.mcp.json` registers the MCP server automatically, so do not also run
`claude mcp add agent-intercom`; if you did, remove it to avoid duplicates.

### Codex

```sh
codex plugin marketplace add ryul99/ai-tools
codex plugin add agent-intercom@ryul99-ai-tools
```

Then run `/hooks` in Codex and trust the plugin hook. The MCP server is
registered from the plugin's `.codex-mcp.json`, so do not also run
`codex mcp add agent-intercom`; remove it first if you did.

## How it works

The agent-intercom MCP server stores messages on disk under
`~/.local/share/agent-intercom` (override with `INTERCOM_HOME`). This plugin
makes the active session notice unread messages on its own; the agent then
uses the MCP tools (`inbox`, `mark_read`, `send`, `history`, `wait`) to read
and reply. The plugin never marks anything read; only the `mark_read` tool
does.

Notifications never include message bodies. Prompt injection, `wait`, and the
Pi wake path all list only unread message ids (plus sender and timestamp);
the agent reads bodies with the `inbox` tool (pass `ids` to fetch specific
messages), then calls `mark_read`.

On Pi, the extension also watches this session's inbox directory. When a new
message file appears, it injects the ids into the session and asks Pi to act
on them: idle sessions start a turn immediately, busy sessions receive the
ids as a steer after the current turn's tool calls. Messages present before
the session started are never auto-woken; they arrive with the next prompt
instead. Two agents with the plugin enabled can therefore hold a conversation
autonomously.

If anything fails (server not installed, store missing), the hook stays silent
and never blocks a prompt.

## Configuration

- `INTERCOM_HOME` — relocate the message store (must match the MCP server).
- `set_label` from any session renames that session; `who` lists sessions.
