# agent-intercom

Surfaces [agent-intercom](https://github.com/ryul99/agent-intercom) messages —
1:1 async messages between agent sessions on the same machine — inside your
coding agent, and registers the MCP server.

One plugin per host, three flavors:

| Host | What the plugin does |
| --- | --- |
| Pi | `pi/agent-intercom.ts` extension registers the MCP server for the session (if the user has not configured one) and injects unread messages into the system prompt before every agent run. |
| Claude Code | `hooks/hooks.json` adds a `UserPromptSubmit` hook that injects unread messages as prompt context, and the bundled `.mcp.json` registers the MCP server. |
| Codex | `.codex-plugin/plugin.json` + `.codex-mcp.json` + the same `hooks/hooks.json`. |

## Setup

### Pi

```sh
pi install git:github.com/ryul99/ai-tools
```

The ai-tools package lists `plugins/agent-intercom/pi/agent-intercom.ts` in
`pi.extensions`. The extension registers the `agent-intercom` MCP server
automatically (an existing `pi mcp add` entry takes precedence and is left
untouched), so no separate MCP registration step is needed.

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

If anything fails (server not installed, store missing), the hook stays silent
and never blocks a prompt.

## Configuration

- `INTERCOM_HOME` — relocate the message store (must match the MCP server).
- `set_label` from any session renames that session; `who` lists sessions.
